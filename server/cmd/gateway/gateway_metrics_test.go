package main

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/mezalabs/meza/internal/models"
	"github.com/prometheus/client_golang/prometheus"
)

// connectionsGauge reads the gauge the way a scrape would.
func connectionsGauge(t *testing.T, gw *Gateway) float64 {
	t.Helper()
	reg := prometheus.NewRegistry()
	reg.MustRegister(gw.connections)
	families, err := reg.Gather()
	if err != nil {
		t.Fatalf("gather: %v", err)
	}
	if len(families) != 1 || families[0].GetName() != "meza_gateway_connections" || len(families[0].GetMetric()) != 1 {
		t.Fatalf("gathered %v, want one meza_gateway_connections series", families)
	}
	m := families[0].GetMetric()[0]
	if len(m.GetLabel()) != 0 {
		t.Errorf("labels = %v, want none", m.GetLabel())
	}
	return m.GetGauge().GetValue()
}

func waitForGauge(t *testing.T, gw *Gateway, want float64) {
	t.Helper()
	waitFor(t, 10*time.Second, "the connections gauge", func() bool { return connectionsGauge(t, gw) == want })
}

// drain keeps reading so the socket answers close frames, as a browser does.
func drain(conn *websocket.Conn) {
	for {
		if _, _, err := conn.Read(context.Background()); err != nil {
			return
		}
	}
}

func TestConnectionsGaugeFollowsDisconnects(t *testing.T) {
	userID := models.NewID()
	srv, _, gw, _ := setupGatewayTest(t, userID, nil)

	// Two sockets on one device are two connections.
	first := dialWS(t, srv, userID)
	readEnvelope(t, first) // READY
	second := dialWS(t, srv, userID)
	readEnvelope(t, second)
	waitForGauge(t, gw, 2)

	first.Close(websocket.StatusNormalClosure, "bye")
	waitForGauge(t, gw, 1)
	second.CloseNow() // dropped without a close frame
	waitForGauge(t, gw, 0)
}

func TestConnectionsGaugeAfterCloseAllConnections(t *testing.T) {
	userID := models.NewID()
	srv, _, gw, _ := setupGatewayTest(t, userID, nil)

	for range 3 {
		conn := dialWS(t, srv, userID)
		readEnvelope(t, conn) // READY
		go drain(conn)
	}
	waitForGauge(t, gw, 3)

	gw.CloseAllConnections()
	waitForGauge(t, gw, 0)
	// Every handler has returned, so nothing is left to take it below zero.
	if n := userClientCount(gw, userID); n != 0 {
		t.Errorf("%d clients still registered", n)
	}
}

func TestConnectionsGaugeAfterFailedHandshakes(t *testing.T) {
	srv, _, gw, _ := setupGatewayTest(t, models.NewID(), nil)
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// Not a WebSocket request: never accepted, never counted.
	resp, err := http.Get(srv.URL + "/ws")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	resp.Body.Close()
	if got := connectionsGauge(t, gw); got != 0 {
		t.Errorf("gauge after a refused upgrade = %v, want 0", got)
	}

	// Accepted, so open and counted, until authentication fails.
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	waitForGauge(t, gw, 1)
	if err := conn.Write(ctx, websocket.MessageBinary, []byte("not an envelope")); err != nil {
		t.Fatalf("write: %v", err)
	}
	drain(conn)
	waitForGauge(t, gw, 0)
}
