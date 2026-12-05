package main

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"connectrpc.com/connect"
	v1 "github.com/mezalabs/meza/gen/meza/v1"
	"github.com/mezalabs/meza/gen/meza/v1/mezav1connect"
	"github.com/mezalabs/meza/internal/auth"
	"github.com/mezalabs/meza/internal/middleware"
	"google.golang.org/protobuf/proto"
)

// Launched by the Chromium case; all listeners are ephemeral loopback. The
// chat RPC, authentication, membership check, routing and CORS are real.
// The fixture replaces federation rotation with a counted one-time exchange.
// No database, shared service or persisted credentials required.
func TestRecoveryBrowserHosts(t *testing.T) {
	dir := os.Getenv("MEZA_TEST_RECOVERY_DIR")
	if dir == "" {
		t.Skip("started by ownership Chromium test")
	}
	dist := os.Getenv("MEZA_TEST_WEB_DIST")
	index, err := os.ReadFile(filepath.Join(dist, "index.html"))
	if err != nil {
		t.Fatal("build the SPA first")
	}
	hosts := []string{}
	frameHashes := []string{}
	spokes := map[string]map[string]string{}
	var spent, exch, preflight, probes, reads [3]atomic.Int32
	assertions := map[string]string{}
	for i := range 3 {
		mux := http.NewServeMux()
		srv := httptest.NewUnstartedServer(middleware.SecurityHeaders(mux))
		origin := "https://" + srv.Listener.Addr().String()
		hosts = append(hosts, origin)
		pub, priv, err := ed25519.GenerateKey(nil)
		if err != nil {
			t.Fatal("fixture key generation failed")
		}
		keys := &auth.Ed25519Keys{PublicKey: pub, PrivateKey: priv, KeyID: "fixture"}
		shadow := "shadow"
		db := newMockChatStore(nil)
		server, err := db.CreateServer(context.Background(), "Recovered", shadow, nil, false)
		if err != nil {
			t.Fatal("fixture setup failed")
		}
		oldA, oldR, err := auth.GenerateTokenPairEd25519(shadow, "federation_test", keys, origin, true)
		if err != nil {
			t.Fatal("fixture pair failed")
		}
		a, r, err := auth.GenerateTokenPairEd25519(shadow, "federation_test", keys, origin, true)
		if err != nil {
			t.Fatal("fixture pair failed")
		}
		spokes[origin] = map[string]string{"instanceUrl": origin, "accessToken": oldA, "refreshToken": oldR, "shadowUserId": shadow, "serverId": server.ID}
		assertions[origin] = "fixture-for-" + origin
		payload, _ := json.Marshal(map[string]string{"token": a})
		frame, _ := proto.Marshal(&v1.GatewayEnvelope{Op: v1.GatewayOpCode_GATEWAY_OP_IDENTIFY, Payload: payload})
		sum := sha256.Sum256(frame)
		frameHashes = append(frameHashes, hex.EncodeToString(sum[:]))
		path, handler := mezav1connect.NewChatServiceHandler(&chatService{chatStore: db}, connect.WithInterceptors(auth.NewConnectInterceptor(pub)))
		chatMux := http.NewServeMux()
		if i == 2 {
			chatMux.Handle(path, handler)
		} else {
			registerChatRoutes(chatMux, path, handler)
		}
		mux.HandleFunc(path, func(w http.ResponseWriter, req *http.Request) {
			if req.URL.Path == mezav1connect.ChatServiceGetServerProcedure && req.Header.Get("Origin") != "" {
				switch {
				case req.Method == "OPTIONS" && strings.Contains(strings.ToLower(req.Header.Get("Access-Control-Request-Headers")), "authorization"):
					preflight[i].Add(1)
				case req.Header.Get("Authorization") == "Bearer recovery-probe":
					probes[i].Add(1)
				case req.Header.Get("Authorization") == "Bearer "+a:
					reads[i].Add(1)
				}
			}
			chatMux.ServeHTTP(w, req)
		})
		assertion := assertions[origin]
		mux.Handle(mezav1connect.FederationServiceFederationRefreshProcedure, middleware.FederationCORS(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
			exch[i].Add(1)
			var input struct{ RefreshToken, AssertionToken string }
			if json.NewDecoder(req.Body).Decode(&input) != nil || input.RefreshToken != oldR || input.AssertionToken != assertion || !spent[i].CompareAndSwap(0, 1) {
				http.Error(w, "denied", 401)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(map[string]string{"accessToken": a, "refreshToken": r})
		})))
		srv.StartTLS()
		defer srv.Close()
	}
	// Serve the base-version directory once in this synthetic profile. Neither
	// the fixture rendezvous file nor the test output contains tokens/frames.
	legacy, _ := json.Marshal(map[string]any{"version": 1, "state": map[string]any{"spokes": spokes}})
	quoted, _ := json.Marshal(string(legacy))
	seed := "<script>if(!localStorage.getItem('meza:origin_auth_format'))localStorage.setItem('meza:federation'," + string(quoted) + ")</script>"
	html := strings.Replace(string(index), "<head>", "<head>"+seed, 1)
	home := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		switch {
		case req.URL.Path == "/":
			w.Header().Set("Content-Type", "text/html")
			w.Write([]byte(html))
		case strings.HasPrefix(req.URL.Path, "/assets/"):
			http.FileServer(http.Dir(dist)).ServeHTTP(w, req)
		case strings.HasPrefix(req.URL.Path, "/meza.v1."):
			w.Header().Set("Content-Type", "application/json")
			switch req.URL.Path {
			case mezav1connect.AuthServiceRegisterProcedure:
				w.Write([]byte(`{"user":{"id":"person","username":"person"},"accessToken":"home-a","refreshToken":"home-r"}`))
			case mezav1connect.FederationServiceCreateFederationAssertionProcedure:
				var in struct{ TargetInstanceUrl string }
				if json.NewDecoder(req.Body).Decode(&in) != nil || req.Header.Get("Authorization") != "Bearer home-a" {
					http.Error(w, "denied", 401)
					return
				}
				json.NewEncoder(w).Encode(map[string]string{"assertionToken": assertions[in.TargetInstanceUrl]})
			default:
				w.Write([]byte(`{}`))
			}
		default:
			http.NotFound(w, req)
		}
	}))
	defer home.Close()
	info, _ := json.Marshal(map[string]any{"home": home.URL, "hosts": hosts, "frames": frameHashes})
	tmp := filepath.Join(dir, "starting")
	if os.WriteFile(tmp, info, 0600) != nil || os.Rename(tmp, filepath.Join(dir, "ready")) != nil {
		t.Fatal("fixture rendezvous failed")
	}
	deadline := time.Now().Add(90 * time.Second)
	for {
		if _, err := os.Stat(filepath.Join(dir, "done")); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("browser did not finish")
		}
		time.Sleep(50 * time.Millisecond)
	}
	for i := range 3 {
		want := int32(1)
		if i == 2 {
			want = 0
		}
		if preflight[i].Load() < 1 || probes[i].Load() != want || reads[i].Load() != want || exch[i].Load() != want || spent[i].Load() != want {
			t.Errorf("host %d preflight/probe/read/exchange/spent = %d/%d/%d/%d/%d", i, preflight[i].Load(), probes[i].Load(), reads[i].Load(), exch[i].Load(), spent[i].Load())
		}
	}
}

func TestRecoveryCORSOnlyOnGetServer(t *testing.T) {
	mux := http.NewServeMux()
	path, handler := mezav1connect.NewChatServiceHandler(&chatService{}, connect.WithInterceptors(auth.NewConnectInterceptor(nil)))
	registerChatRoutes(mux, path, handler)
	for _, method := range []string{mezav1connect.ChatServiceGetServerProcedure, mezav1connect.ChatServiceListServersProcedure} {
		r := httptest.NewRequest("OPTIONS", method, nil)
		r.Header.Set("Origin", "https://home.invalid")
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		if (w.Header().Get("Access-Control-Allow-Origin") == "https://home.invalid") != (method == mezav1connect.ChatServiceGetServerProcedure) {
			t.Error("unexpected cross-origin grant on", method)
		}
	}
}
