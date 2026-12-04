// Disposable in-network RPC client. No proxy, DNS fallback, redirect or retries.
package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"time"
)

func rpc(ip, method, payload string, status int, want map[string]string) bool {
	client := &http.Client{Transport: &http.Transport{}, Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Post("http://"+net.JoinHostPort(ip, "8081")+"/meza.v1.AuthService/"+method, "application/json", strings.NewReader(payload))
	if err != nil {
		return false
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, 4097))
	return err == nil && matches(res.StatusCode, data, status, want)
}

func matches(actual int, data []byte, status int, want map[string]string) bool {
	var got map[string]string
	if len(data) > 4096 || actual != status || json.Unmarshal(data, &got) != nil {
		return false
	}
	for k, v := range want {
		if got[k] != v {
			return false
		}
	}
	return true
}

func main() {
	if len(os.Args) != 3 || net.ParseIP(os.Args[1]) == nil {
		os.Exit(2)
	}
	if !rpc(os.Args[1], "GetSalt", `{"identifier":"private-smoke"}`, 200, map[string]string{"salt": os.Args[2]}) {
		fmt.Fprintln(os.Stderr, "GetSalt mismatch")
		os.Exit(1)
	}
	if !rpc(os.Args[1], "ListDevices", `{}`, 401, map[string]string{"code": "unauthenticated", "message": "authentication required"}) {
		fmt.Fprintln(os.Stderr, "ListDevices mismatch")
		os.Exit(1)
	}
	fmt.Println("GetSalt 200 matched; ListDevices 401 unauthenticated matched")
}
