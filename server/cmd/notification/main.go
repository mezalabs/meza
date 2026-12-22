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

	firebase "firebase.google.com/go/v4"
	"firebase.google.com/go/v4/messaging"
	"connectrpc.com/connect"
	"github.com/mezalabs/meza/gen/meza/v1/mezav1connect"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/config"
	"github.com/mezalabs/meza/internal/database"
	"github.com/mezalabs/meza/internal/middleware"
	bfnats "github.com/mezalabs/meza/internal/nats"
	"github.com/mezalabs/meza/internal/observability"
	bfredis "github.com/mezalabs/meza/internal/redis"
	"github.com/mezalabs/meza/internal/store"
	"google.golang.org/api/option"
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

	deviceStore := store.NewDeviceStore(pool)
	prefStore := store.NewNotificationPreferenceStore(pool)
	chatStore := store.NewChatStore(pool)
	groupStore := store.NewChannelGroupStore(pool)
	authStore := store.NewAuthStore(pool)

	// Initialize FCM client if credentials are configured.
	var fcmClient *messaging.Client
	if cfg.FCMCredentialsFile != "" {
		opt := option.WithCredentialsFile(cfg.FCMCredentialsFile)
		app, err := firebase.NewApp(ctx, nil, opt)
		if err != nil {
			slog.Error("init firebase app", "err", err)
			os.Exit(1)
		}
		fcmClient, err = app.Messaging(ctx)
		if err != nil {
			slog.Error("init fcm messaging client", "err", err)
			os.Exit(1)
		}
		if err := probeFCMAuth(ctx, fcmClient); err != nil {
			slog.Error("FCM startup probe failed", "err", err)
			os.Exit(1)
		}
		slog.Info("FCM startup probe ok")
		slog.Info("FCM push notifications enabled")
	} else {
		slog.Info("FCM not configured (MEZA_FCM_CREDENTIALS_FILE not set), mobile push disabled")
	}

	svc := newNotificationService(deviceStore, prefStore, chatStore, groupStore, chatStore, authStore, rdb, nc, cfg, fcmClient)
	svc.blocks = store.NewBlockStore(pool)

	// Start NATS consumers for device connectivity tracking and event processing.
	if err := svc.StartConsumers(ctx); err != nil {
		slog.Error("start consumers", "err", err)
		os.Exit(1)
	}

	// Start the background reaper that deletes stale device rows.
	svc.startDeviceReaper(ctx)

	// Build interceptor options: user existence check, federation boundary,
	// and optional Ed25519 dual validation.
	interceptorOpts := []auth.InterceptorOption{
		auth.WithUserExistenceCheck(authStore),
		auth.WithBlockFederated(),
	}

	// Load Ed25519 public key (required for JWT verification).
	ed25519PubKey, err := auth.LoadEd25519PublicKey(cfg.Ed25519PublicKey, cfg.Ed25519PublicKeyFile)
	if err != nil || ed25519PubKey == nil {
		slog.Error("Ed25519 public key is required", "err", err)
		os.Exit(1)
	}
	interceptorOpts = append(interceptorOpts, auth.WithVerificationCache(auth.NewVerificationCache()))
	slog.Info("Ed25519 token verification enabled for notification service")

	interceptor := connect.WithInterceptors(observability.NewMetrics("notification").Interceptor(), auth.NewConnectInterceptor(ed25519PubKey, interceptorOpts...))

	mux := http.NewServeMux()
	path, handler := mezav1connect.NewNotificationServiceHandler(svc, interceptor)
	mux.Handle(path, handler)

	mux.HandleFunc("/health", healthHandler)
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

	slog.Info("notification service listening", "addr", cfg.ListenAddr)
	if err := srv.ListenAndServe(); err != http.ErrServerClosed {
		slog.Error("listen error", "err", err)
		os.Exit(1)
	}

	slog.Info("server stopped gracefully")
}

func healthHandler(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]string{"status": "ok"})
}
