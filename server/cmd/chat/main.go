package main

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"connectrpc.com/connect"
	"github.com/mezalabs/meza/gen/meza/v1/mezav1connect"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/channelpurge"
	"github.com/mezalabs/meza/internal/config"
	"github.com/mezalabs/meza/internal/database"
	"github.com/mezalabs/meza/internal/embed"
	"github.com/mezalabs/meza/internal/imageproxy"
	"github.com/mezalabs/meza/internal/middleware"
	bfnats "github.com/mezalabs/meza/internal/nats"
	"github.com/mezalabs/meza/internal/observability"
	"github.com/mezalabs/meza/internal/permissions"
	"github.com/mezalabs/meza/internal/ratelimit"
	bfredis "github.com/mezalabs/meza/internal/redis"
	"github.com/mezalabs/meza/internal/store"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	cfg := config.MustLoad()
	logger := observability.NewLogger(cfg.LogLevel)
	slog.SetDefault(logger)

	pool, err := database.NewPostgresPool(ctx, cfg.PostgresURL)
	if err != nil {
		slog.Error("connect postgres", "err", err)
		os.Exit(1)
	}
	defer pool.Close()

	scyllaSession, err := database.NewScyllaSession(cfg.ScyllaHosts, "meza")
	if err != nil {
		slog.Error("connect scylla", "err", err)
		os.Exit(1)
	}
	defer scyllaSession.Close()
	scyllaMonitor := database.NewScyllaMonitor(scyllaSession)
	go scyllaMonitor.Run(ctx)

	rdb, err := bfredis.NewClient(ctx, cfg.RedisURL)
	if err != nil {
		slog.Error("connect redis", "err", err)
		os.Exit(1)
	}
	defer rdb.Close()

	nc, err := bfnats.NewClient(cfg.NatsURL)
	if err != nil {
		slog.Error("connect nats", "err", err)
		os.Exit(1)
	}
	defer nc.Drain()

	chatStore := store.NewChatStore(pool)
	messageStore := store.NewMessageStore(scyllaSession)
	inviteStore := store.NewInviteStore(pool)
	roleStore := store.NewRoleStore(pool)
	banStore := store.NewBanStore(pool)
	pinStore := store.NewPinStore(pool)
	emojiStore := store.NewEmojiStore(pool)
	auditStore := store.NewAuditLogStore(pool)
	soundboardStore := store.NewSoundboardStore(pool)
	reactionStore := store.NewReactionStore(pool)
	readStateStore := store.NewReadStateStore(pool)
	authStore := store.NewAuthStore(pool)
	mediaStore := store.NewMediaStore(pool)
	linkPreviewStore := store.NewLinkPreviewStore(pool)
	channelGroupStore := store.NewChannelGroupStore(pool)
	permissionOverrideStore := store.NewPermissionOverrideStore(pool)
	blockStore := store.NewBlockStore(pool)
	friendStore := store.NewFriendStore(pool)
	keyEnvelopeStore := store.NewKeyEnvelopeStore(pool)
	webhookStore := store.NewWebhookStore(pool)
	reportStore := store.NewReportStore(pool)
	permCache := permissions.NewCache(rdb)

	// Clean up key bundles on expired/revoked invites (best-effort, non-blocking).
	if n, err := inviteStore.CleanExpiredKeyBundles(ctx); err != nil {
		slog.Warn("failed to clean expired invite key bundles", "err", err)
	} else if n > 0 {
		slog.Info("cleaned expired invite key bundles", "count", n)
	}

	imageSigner, err := imageproxy.NewSigner(cfg.ImageProxySecret)
	if err != nil {
		slog.Error("MEZA_IMAGE_PROXY_SECRET", "err", err)
		os.Exit(1)
	}
	if imageSigner == nil {
		slog.Warn("MEZA_IMAGE_PROXY_SECRET not set: images sent by webhooks are not shown")
	}

	svc := newChatService(chatServiceConfig{
		Pool:                    pool,
		ChatStore:               chatStore,
		MessageStore:            messageStore,
		InviteStore:             inviteStore,
		RoleStore:               roleStore,
		BanStore:                banStore,
		PinStore:                pinStore,
		EmojiStore:              emojiStore,
		AuditStore:              auditStore,
		SoundboardStore:         soundboardStore,
		ReactionStore:           reactionStore,
		ReadStateStore:          readStateStore,
		NotificationPrefStore:   store.NewNotificationPreferenceStore(pool),
		AuthStore:               authStore,
		BlockStore:              blockStore,
		FriendStore:             friendStore,
		MediaStore:              mediaStore,
		LinkPreviewStore:        linkPreviewStore,
		ChannelGroupStore:       channelGroupStore,
		PermissionOverrideStore: permissionOverrideStore,
		ChannelAccess:           store.NewChannelPermissionStore(pool),
		WebhookStore:            webhookStore,
		ReportStore:             reportStore,
		SpaceStore:              store.NewSpaceStore(pool),
		EncryptionChecker:       keyEnvelopeStore,
		NC:                      nc,
		RDB:                     rdb,
		PermCache:               permCache,
		ImageSigner:             imageSigner,
		PlatformAdminIDs:        cfg.PlatformAdminIDs,
	})

	// Resume Space captures and deletions interrupted between Postgres and
	// Scylla.
	svc.startSpaceReconciler(ctx)
	svc.startAuditRetention(ctx)
	channelpurge.NewWorker(store.NewChannelPurgeStore(pool), messageStore, linkPreviewStore).Start(ctx)

	// Build interceptor options: user existence check, token blocklist, + optional Ed25519 dual validation
	blocklist := auth.NewTokenBlocklist(rdb)
	interceptorOpts := []auth.InterceptorOption{
		auth.WithUserExistenceCheck(authStore),
		auth.WithTokenBlocklist(blocklist),
	}

	// Load Ed25519 public key (required for JWT verification).
	ed25519PubKey, err := auth.LoadEd25519PublicKey(cfg.Ed25519PublicKey, cfg.Ed25519PublicKeyFile)
	if err != nil || ed25519PubKey == nil {
		slog.Error("Ed25519 public key is required", "err", err)
		os.Exit(1)
	}
	interceptorOpts = append(interceptorOpts, auth.WithVerificationCache(auth.NewVerificationCache()))
	slog.Info("Ed25519 token verification enabled for chat service")

	// ResolveInvite is public so unauthenticated users can preview invite links.
	interceptorOpts = append(interceptorOpts, auth.WithPublicProcedures(mezav1connect.ChatServiceResolveInviteProcedure))
	interceptor := connect.WithInterceptors(observability.NewMetrics("chat").Interceptor(), auth.NewConnectInterceptor(ed25519PubKey, interceptorOpts...))

	// Rate limit: 50 req/s burst 50 per IP for chat endpoints.
	// A single page load triggers ~10-15 concurrent API calls (listServers,
	// listChannels, listMembers, listRoles, getMessages, listEmojis, etc.),
	// so the burst must comfortably exceed that while still catching rapid-fire abuse.
	chatLimiter := ratelimit.New(50, 50)

	mux := http.NewServeMux()
	path, handler := mezav1connect.NewChatServiceHandler(svc, interceptor)
	registerChatRoutes(mux, path, chatLimiter.Wrap(handler))

	// Start embed worker for link preview fetching.
	embedWorker := embed.NewWorker(nc, linkPreviewStore, chatStore, messageStore)
	embedSub, err := embedWorker.Start()
	if err != nil {
		slog.Error("start embed worker", "err", err)
		os.Exit(1)
	}
	defer embedSub.Drain()

	// Subscribe to internal key rotation events for system messages.
	keyRotSub, err := svc.subscribeKeyRotation()
	if err != nil {
		slog.Error("subscribe key rotation", "err", err)
		os.Exit(1)
	}
	defer keyRotSub.Drain()

	registerWebhookRoutes(mux, svc)

	mux.HandleFunc("/health", healthHandler)
	mux.HandleFunc("/readyz", readinessHandler(scyllaMonitor))
	mux.Handle("/metrics", observability.MetricsHandler())

	p := new(http.Protocols)
	p.SetHTTP1(true)
	p.SetUnencryptedHTTP2(true)

	srv := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           middleware.SecurityHeaders(mux),
		Protocols:         p,
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	go func() {
		<-ctx.Done()
		slog.Info("shutdown signal received, draining connections")
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if err := srv.Shutdown(shutdownCtx); err != nil {
			slog.Error("server shutdown error", "err", err)
		}
	}()

	slog.Info("chat service listening", "addr", cfg.ListenAddr)
	if err := srv.ListenAndServe(); err != http.ErrServerClosed {
		slog.Error("listen error", "err", err)
		os.Exit(1)
	}

	slog.Info("server stopped gracefully")
}

// GetServer is the only chat read needed to confirm a recovered membership.
// It retains the same auth interceptor, rate limiter and membership check as
// the same-origin route. Do not put CORS around the whole chat service.
func registerChatRoutes(mux *http.ServeMux, path string, handler http.Handler) {
	mux.Handle(path, handler)
	getServer := middleware.FederationCORS(handler)
	mux.HandleFunc(mezav1connect.ChatServiceGetServerProcedure, func(w http.ResponseWriter, r *http.Request) {
		// A proxy-generated CORS-readable 401 alone does not identify this route.
		w.Header().Set("Meza-Recovery-Read", mezav1connect.ChatServiceGetServerProcedure)
		w.Header().Set("Access-Control-Expose-Headers", "Access-Control-Allow-Origin, Meza-Recovery-Read")
		getServer.ServeHTTP(w, r)
	})
}

func healthHandler(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
}

// scyllaReadyGrace is how long the Scylla session may fail before chat
// reports not ready, so a brief blip doesn't drain every pod at once.
const scyllaReadyGrace = 30 * time.Second

// readinessHandler fails while the Scylla session has been unhealthy for
// longer than scyllaReadyGrace. Message reads and writes, chat's core RPCs,
// need Scylla. It reads the monitor's cached state rather than querying.
//
// Readiness takes a pod out of the Service without restarting it. Keep Scylla
// out of liveness (/health): an outage would restart every pod and fix nothing.
func readinessHandler(scylla *database.ScyllaMonitor) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if err := scylla.Check(scyllaReadyGrace); err != nil {
			w.WriteHeader(http.StatusServiceUnavailable)
			json.NewEncoder(w).Encode(map[string]string{"status": "not ready", "scylla": err.Error()})
			return
		}
		json.NewEncoder(w).Encode(map[string]string{"status": "ready"})
	}
}

// registerWebhookRoutes mounts the webhook execution endpoints: plain HTTP,
// not ConnectRPC, no JWT auth. They authenticate with the token in the URL.
func registerWebhookRoutes(mux *http.ServeMux, svc *chatService) {
	// Generic Discord-style JSON. Per-IP rate limit: 5 req/s burst 10.
	webhookLimiter := ratelimit.New(5, 10)
	mux.Handle("/webhooks/", webhookCORS(webhookLimiter.Wrap(http.HandlerFunc(svc.handleWebhookExecute))))

	// GitHub-compatible path. Every GitHub delivery to this instance comes
	// from GitHub's hook IP ranges, whichever repository sent it, so it gets a
	// separate, looser per-IP budget; per-webhook limits apply inside.
	githubWebhookLimiter := ratelimit.New(20, 200)
	mux.Handle("/webhooks/{webhookID}/{token}/github", webhookCORS(githubWebhookLimiter.Wrap(http.HandlerFunc(svc.handleGitHubWebhook))))
}

// webhookCORS lets a browser call the webhook routes from any origin, so
// settings can send a test through the public URL the way a real sender
// would. Safe because these routes authenticate with the token in the URL and
// never read cookies: no credentials are allowed. Preflights are answered
// here, before the rate limiter and the POST-only check.
func webhookCORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Access-Control-Allow-Origin", "*")
		if r.Method == http.MethodOptions {
			h.Set("Access-Control-Allow-Methods", "POST, OPTIONS")
			h.Set("Access-Control-Allow-Headers", "Content-Type")
			h.Set("Access-Control-Max-Age", "86400")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}
