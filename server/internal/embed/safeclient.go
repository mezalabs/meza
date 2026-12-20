package embed

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"syscall"
	"time"
)

// blockedCIDRs are IP ranges that must never be fetched (SSRF protection).
var blockedCIDRs []*net.IPNet

func init() {
	for _, cidr := range []string{
		"127.0.0.0/8",    // Loopback
		"10.0.0.0/8",     // RFC1918 private
		"172.16.0.0/12",  // RFC1918 private
		"192.168.0.0/16", // RFC1918 private
		"169.254.0.0/16", // Link-local (AWS metadata 169.254.169.254)
		"0.0.0.0/8",      // "This" network
		"100.64.0.0/10",  // Carrier-grade NAT
		"192.0.0.0/24",   // IETF protocol assignments
		"198.18.0.0/15",  // Benchmarking
		"224.0.0.0/4",    // Multicast
		"240.0.0.0/4",    // Reserved, broadcast
		"::/128",         // Unspecified; Linux connects it to loopback
		"::1/128",        // IPv6 loopback
		"fc00::/7",       // IPv6 ULA
		"fe80::/10",      // IPv6 link-local
		"fec0::/10",      // IPv6 site-local (deprecated)
		"ff00::/8",       // IPv6 multicast
		"64:ff9b::/96",   // NAT64, which can reach any IPv4 address
		"64:ff9b:1::/48", // NAT64, local use
		"2002::/16",      // 6to4, likewise
	} {
		_, ipNet, err := net.ParseCIDR(cidr)
		if err != nil {
			panic(fmt.Sprintf("invalid CIDR %s: %v", cidr, err))
		}
		blockedCIDRs = append(blockedCIDRs, ipNet)
	}
}

// isBlockedIP returns true if the IP is in a blocked range.
func isBlockedIP(ip net.IP) bool {
	for _, cidr := range blockedCIDRs {
		if cidr.Contains(ip) {
			return true
		}
	}
	return false
}

// NewSafeClient returns an HTTP client that blocks connections to internal IP ranges.
// It validates resolved IPs after DNS resolution but before TCP connect,
// preventing DNS rebinding attacks.
func NewSafeClient() *http.Client {
	dialer := &net.Dialer{
		Timeout: 5 * time.Second,
		Control: func(network, address string, c syscall.RawConn) error {
			host, _, err := net.SplitHostPort(address)
			if err != nil {
				return fmt.Errorf("invalid address: %w", err)
			}
			ip := net.ParseIP(host)
			if ip == nil {
				return fmt.Errorf("could not parse IP: %s", host)
			}
			if isBlockedIP(ip) {
				return fmt.Errorf("blocked IP: %s", ip)
			}
			return nil
		},
	}

	transport := &http.Transport{
		DialContext:         dialer.DialContext,
		TLSHandshakeTimeout: 5 * time.Second,
		MaxIdleConns:        10,
		IdleConnTimeout:     30 * time.Second,
	}

	return &http.Client{
		Transport: transport,
		Timeout:   10 * time.Second,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 3 {
				return fmt.Errorf("too many redirects")
			}
			// Only allow HTTP/HTTPS schemes on redirect.
			if req.URL.Scheme != "http" && req.URL.Scheme != "https" {
				return fmt.Errorf("blocked scheme: %s", req.URL.Scheme)
			}
			// Only allow ports 80 and 443.
			port := req.URL.Port()
			if port != "" && port != "80" && port != "443" {
				return fmt.Errorf("blocked port: %s", port)
			}
			return nil
		},
	}
}

// ValidateURL checks that a URL is safe to fetch (scheme, host, port).
func ValidateURL(rawURL string) error {
	u, err := url.Parse(rawURL)
	if err != nil {
		return fmt.Errorf("invalid URL: %w", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return fmt.Errorf("unsupported scheme: %s", u.Scheme)
	}
	if u.Host == "" {
		return fmt.Errorf("missing host")
	}
	// Block non-standard ports.
	port := u.Port()
	if port != "" && port != "80" && port != "443" {
		return fmt.Errorf("non-standard port: %s", port)
	}
	return nil
}

// FetchHTML fetches a URL with the safe client, returning the response.
// The caller must close the response body.
// Only GET requests with Accept: text/html are sent.
func FetchHTML(ctx context.Context, client *http.Client, rawURL string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return nil, fmt.Errorf("create request: %w", err)
	}
	req.Header.Set("User-Agent", "MezaBot/1.0")
	req.Header.Set("Accept", "text/html")

	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("fetch: %w", err)
	}

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		resp.Body.Close()
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}

	return resp, nil
}
