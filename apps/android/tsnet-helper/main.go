package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"

	"tailscale.com/ipn"
	"tailscale.com/net/netmon"
	"tailscale.com/tsnet"
)

type netInterfaceState struct {
	mu      sync.RWMutex
	ifName  string
	addrs   []string
}

func newNetInterfaceState() *netInterfaceState {
	return &netInterfaceState{
		ifName: "wlan0",
		addrs:  []string{"10.0.2.15/24"},
	}
}

func (n *netInterfaceState) Set(ifName string, addrs []string) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if strings.TrimSpace(ifName) != "" {
		n.ifName = strings.TrimSpace(ifName)
	}
	cleaned := make([]string, 0, len(addrs))
	for _, a := range addrs {
		if s := strings.TrimSpace(a); s != "" {
			cleaned = append(cleaned, s)
		}
	}
	if len(cleaned) > 0 {
		n.addrs = cleaned
	}
}

func (n *netInterfaceState) Interfaces() ([]netmon.Interface, error) {
	n.mu.RLock()
	ifName := n.ifName
	rawAddrs := append([]string(nil), n.addrs...)
	n.mu.RUnlock()

	altAddrs := make([]net.Addr, 0, len(rawAddrs))
	for _, raw := range rawAddrs {
		if ip, ipNet, err := net.ParseCIDR(raw); err == nil {
			ipNet.IP = ip
			altAddrs = append(altAddrs, ipNet)
		} else if ip := net.ParseIP(raw); ip != nil {
			mask := net.CIDRMask(32, 32)
			if ip.To4() == nil {
				mask = net.CIDRMask(128, 128)
			}
			altAddrs = append(altAddrs, &net.IPNet{IP: ip, Mask: mask})
		}
	}
	if len(altAddrs) == 0 {
		_, ipNet, _ := net.ParseCIDR("10.0.2.15/24")
		altAddrs = append(altAddrs, ipNet)
	}

	_, loNet, _ := net.ParseCIDR("127.0.0.1/8")
	return []netmon.Interface{
		{
			Interface: &net.Interface{
				Index: 1,
				MTU:   65536,
				Name:  "lo",
				Flags: net.FlagUp | net.FlagLoopback | net.FlagRunning,
			},
			AltAddrs: []net.Addr{loNet},
		},
		{
			Interface: &net.Interface{
				Index: 2,
				MTU:   1500,
				Name:  ifName,
				Flags: net.FlagUp | net.FlagBroadcast | net.FlagMulticast | net.FlagRunning,
			},
			AltAddrs: altAddrs,
		},
	}, nil
}

type dnsState struct {
	mu      sync.RWMutex
	servers []string
}

func newDNSState(initial []string) *dnsState {
	s := &dnsState{}
	s.Set(initial)
	return s
}

func (d *dnsState) Set(servers []string) {
	cleaned := make([]string, 0, len(servers)+2)
	seen := make(map[string]struct{})
	add := func(raw string) {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			return
		}
		if _, _, err := net.SplitHostPort(raw); err != nil {
			raw = net.JoinHostPort(raw, "53")
		}
		if _, ok := seen[raw]; !ok {
			seen[raw] = struct{}{}
			cleaned = append(cleaned, raw)
		}
	}
	for _, s := range servers {
		add(s)
	}
	// Reliable fallbacks when Android provides no DNS or switches networks.
	add("1.1.1.1:53")
	add("8.8.8.8:53")
	d.mu.Lock()
	d.servers = cleaned
	d.mu.Unlock()
}

func (d *dnsState) List() []string {
	d.mu.RLock()
	defer d.mu.RUnlock()
	out := make([]string, len(d.servers))
	copy(out, d.servers)
	return out
}

func installCustomResolver(dns *dnsState) {
	dialer := &net.Dialer{Timeout: 4 * time.Second}
	net.DefaultResolver = &net.Resolver{
		PreferGo: true,
		Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
			servers := dns.List()
			var lastErr error
			for _, srv := range servers {
				conn, err := dialer.DialContext(ctx, network, srv)
				if err == nil {
					return conn, nil
				}
				lastErr = err
			}
			if lastErr == nil {
				lastErr = errors.New("no DNS servers configured")
			}
			return nil, lastErr
		},
	}
}

type TailnetSnapshot struct {
	ID             string `json:"id"`
	Hostname       string `json:"hostname"`
	Status         string `json:"status"` // starting | needs_login | running | stopped | error
	AuthURL        string `json:"authUrl,omitempty"`
	TailnetName    string `json:"tailnetName,omitempty"`
	MagicDNSSuffix string `json:"magicDnsSuffix,omitempty"`
	SelfDNSName    string `json:"selfDnsName,omitempty"`
	SelfIP         string `json:"selfIp,omitempty"`
	ProxyPort      int    `json:"proxyPort"`
	LastError      string `json:"lastError,omitempty"`
}

type tailnetInstance struct {
	id       string
	hostname string
	dir      string
	secret   string

	ts          *tsnet.Server
	proxyLn     net.Listener
	proxyServer *http.Server
	proxyPort   int

	ctx    context.Context
	cancel context.CancelFunc

	mu          sync.RWMutex
	snapshot    TailnetSnapshot
	loginIssued bool
}

type manager struct {
	secret string
	dns    *dnsState
	netIf  *netInterfaceState

	mu        sync.Mutex
	instances map[string]*tailnetInstance
}

func newManager(secret string, dns *dnsState, netIf *netInterfaceState) *manager {
	return &manager{
		secret:    secret,
		dns:       dns,
		netIf:     netIf,
		instances: make(map[string]*tailnetInstance),
	}
}

type startTailnetReq struct {
	ID       string `json:"id"`
	Hostname string `json:"hostname"`
	Dir      string `json:"dir"`
	AuthKey  string `json:"authKey,omitempty"`
}

type stopTailnetReq struct {
	ID     string `json:"id"`
	Logout bool   `json:"logout,omitempty"`
}

type dnsUpdateReq struct {
	Servers       []string `json:"servers"`
	InterfaceName string   `json:"interfaceName,omitempty"`
	Addresses     []string `json:"addresses,omitempty"`
}

func (m *manager) startTailnet(req startTailnetReq) (TailnetSnapshot, error) {
	if req.ID == "" || req.Dir == "" {
		return TailnetSnapshot{}, errors.New("id and dir are required")
	}
	if req.Hostname == "" {
		req.Hostname = "t3-android"
	}

	m.mu.Lock()
	if existing, ok := m.instances[req.ID]; ok {
		snap := existing.getSnapshot()
		m.mu.Unlock()
		return snap, nil
	}
	m.mu.Unlock()

	if err := os.MkdirAll(req.Dir, 0o700); err != nil {
		return TailnetSnapshot{}, fmt.Errorf("mkdir %s: %w", req.Dir, err)
	}

	proxyLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return TailnetSnapshot{}, fmt.Errorf("listen proxy: %w", err)
	}
	proxyPort := proxyLn.Addr().(*net.TCPAddr).Port

	ctx, cancel := context.WithCancel(context.Background())
	ts := &tsnet.Server{
		Dir:       req.Dir,
		Hostname:  req.Hostname,
		AuthKey:   req.AuthKey,
		Ephemeral: false,
		Logf: func(format string, args ...any) {
			// Keep stderr concise; suppress chatty netcheck logs.
			msg := fmt.Sprintf(format, args...)
			if strings.Contains(msg, "AuthURL") || strings.Contains(msg, "error") || strings.Contains(msg, "ERROR") || strings.Contains(msg, "Listening") {
				log.Printf("[tsnet:%s] %s", req.ID, msg)
			}
		},
	}

	inst := &tailnetInstance{
		id:        req.ID,
		hostname:  req.Hostname,
		dir:       req.Dir,
		secret:    m.secret,
		ts:        ts,
		proxyLn:   proxyLn,
		proxyPort: proxyPort,
		ctx:       ctx,
		cancel:    cancel,
		snapshot: TailnetSnapshot{
			ID:        req.ID,
			Hostname:  req.Hostname,
			Status:    "starting",
			ProxyPort: proxyPort,
		},
	}

	expectedAuth := "Basic " + base64.StdEncoding.EncodeToString([]byte("t3:"+m.secret))
	inst.proxyServer = &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			inst.handleProxy(w, r, expectedAuth)
		}),
	}

	m.mu.Lock()
	m.instances[req.ID] = inst
	m.mu.Unlock()

	go func() {
		if err := inst.proxyServer.Serve(proxyLn); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Printf("[proxy:%s] stopped: %v", req.ID, err)
		}
	}()

	go inst.run()

	return inst.getSnapshot(), nil
}

func (inst *tailnetInstance) getSnapshot() TailnetSnapshot {
	inst.mu.RLock()
	defer inst.mu.RUnlock()
	return inst.snapshot
}

func (inst *tailnetInstance) updateSnapshot(fn func(s *TailnetSnapshot)) {
	inst.mu.Lock()
	fn(&inst.snapshot)
	inst.mu.Unlock()
}

func (inst *tailnetInstance) run() {
	if err := inst.ts.Start(); err != nil {
		inst.updateSnapshot(func(s *TailnetSnapshot) {
			s.Status = "error"
			s.LastError = err.Error()
		})
		return
	}

	lc, err := inst.ts.LocalClient()
	if err != nil {
		inst.updateSnapshot(func(s *TailnetSnapshot) {
			s.Status = "error"
			s.LastError = err.Error()
		})
		return
	}

	refreshStatus := func() {
		stCtx, cancel := context.WithTimeout(inst.ctx, 5*time.Second)
		defer cancel()
		st, err := lc.Status(stCtx)
		if err != nil || st == nil {
			return
		}
		inst.updateSnapshot(func(s *TailnetSnapshot) {
			if st.CurrentTailnet != nil {
				s.TailnetName = st.CurrentTailnet.Name
				s.MagicDNSSuffix = strings.TrimSuffix(st.CurrentTailnet.MagicDNSSuffix, ".")
			}
			if st.Self != nil {
				s.SelfDNSName = strings.TrimSuffix(st.Self.DNSName, ".")
			}
			if len(st.TailscaleIPs) > 0 {
				s.SelfIP = st.TailscaleIPs[0].String()
			}
			if st.AuthURL != "" && s.Status != "running" {
				s.AuthURL = st.AuthURL
			}
		})
	}

	watcher, err := lc.WatchIPNBus(inst.ctx, ipn.NotifyInitialState|ipn.NotifyNoPrivateKeys)
	if err != nil {
		inst.updateSnapshot(func(s *TailnetSnapshot) {
			s.Status = "error"
			s.LastError = err.Error()
		})
		return
	}
	defer watcher.Close()

	for {
		n, err := watcher.Next()
		if err != nil {
			if inst.ctx.Err() != nil {
				return
			}
			inst.updateSnapshot(func(s *TailnetSnapshot) {
				s.Status = "error"
				s.LastError = err.Error()
			})
			return
		}

		if n.BrowseToURL != nil && *n.BrowseToURL != "" {
			url := *n.BrowseToURL
			inst.updateSnapshot(func(s *TailnetSnapshot) {
				s.Status = "needs_login"
				s.AuthURL = url
				s.LastError = ""
			})
		}

		if n.State != nil {
			switch *n.State {
			case ipn.Running:
				inst.updateSnapshot(func(s *TailnetSnapshot) {
					s.Status = "running"
					s.AuthURL = ""
					s.LastError = ""
				})
				refreshStatus()
			case ipn.NeedsLogin:
				inst.updateSnapshot(func(s *TailnetSnapshot) {
					s.Status = "needs_login"
				})
				inst.mu.Lock()
				alreadyIssued := inst.loginIssued
				inst.loginIssued = true
				inst.mu.Unlock()
				if !alreadyIssued {
					go func() {
						lCtx, cancel := context.WithTimeout(inst.ctx, 15*time.Second)
						defer cancel()
						if err := lc.StartLoginInteractive(lCtx); err != nil && inst.ctx.Err() == nil {
							log.Printf("[tsnet:%s] StartLoginInteractive: %v", inst.id, err)
						}
					}()
				}
			case ipn.Starting:
				inst.updateSnapshot(func(s *TailnetSnapshot) {
					if s.Status != "needs_login" {
						s.Status = "starting"
					}
				})
			case ipn.Stopped:
				inst.updateSnapshot(func(s *TailnetSnapshot) {
					s.Status = "stopped"
				})
			}
		}

		if n.Prefs != nil {
			refreshStatus()
		}
	}
}

func (inst *tailnetInstance) stop(logout bool) {
	if logout {
		if lc, err := inst.ts.LocalClient(); err == nil {
			lCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			_ = lc.Logout(lCtx)
			cancel()
		}
	}
	inst.cancel()
	if inst.proxyServer != nil {
		_ = inst.proxyServer.Close()
	}
	if inst.ts != nil {
		_ = inst.ts.Close()
	}
	if logout && inst.dir != "" {
		_ = os.RemoveAll(inst.dir)
	}
}

func (inst *tailnetInstance) handleProxy(w http.ResponseWriter, r *http.Request, expectedAuth string) {
	gotAuth := r.Header.Get("Proxy-Authorization")
	if subtle.ConstantTimeCompare([]byte(gotAuth), []byte(expectedAuth)) != 1 {
		w.Header().Set("Proxy-Authenticate", `Basic realm="t3-tsnet"`)
		http.Error(w, "proxy auth required", http.StatusProxyAuthRequired)
		return
	}

	if r.Method == http.MethodConnect {
		inst.handleConnect(w, r)
		return
	}

	// Plain HTTP WebSocket upgrade (`ws://host:port/ws`) through the HTTP proxy.
	if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		inst.handlePlainUpgrade(w, r)
		return
	}

	// Plain HTTP proxy fallback for http://host:port targets over WireGuard.
	outReq := r.Clone(r.Context())
	outReq.RequestURI = ""
	outReq.Header.Del("Proxy-Authorization")
	outReq.Header.Del("Proxy-Connection")
	resp, err := inst.ts.HTTPClient().Transport.RoundTrip(outReq)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	defer resp.Body.Close()
	for k, vv := range resp.Header {
		for _, v := range vv {
			w.Header().Add(k, v)
		}
	}
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body)
}

func (inst *tailnetInstance) handleConnect(w http.ResponseWriter, r *http.Request) {
	dialCtx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()

	targetConn, err := inst.ts.Dial(dialCtx, "tcp", r.Host)
	if err != nil {
		http.Error(w, fmt.Sprintf("tsnet dial %s: %v", r.Host, err), http.StatusBadGateway)
		return
	}

	hj, ok := w.(http.Hijacker)
	if !ok {
		_ = targetConn.Close()
		http.Error(w, "hijacking not supported", http.StatusInternalServerError)
		return
	}
	clientConn, buf, err := hj.Hijack()
	if err != nil {
		_ = targetConn.Close()
		return
	}

	_, err = clientConn.Write([]byte("HTTP/1.1 200 Connection Established\r\n\r\n"))
	if err != nil {
		_ = clientConn.Close()
		_ = targetConn.Close()
		return
	}

	var clientReader io.Reader = clientConn
	if buf != nil && buf.Reader.Buffered() > 0 {
		clientReader = io.MultiReader(buf.Reader, clientConn)
	}

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, _ = io.Copy(targetConn, clientReader)
		if tc, ok := targetConn.(interface{ CloseWrite() error }); ok {
			_ = tc.CloseWrite()
		}
	}()
	go func() {
		defer wg.Done()
		_, _ = io.Copy(clientConn, targetConn)
		if cc, ok := clientConn.(interface{ CloseWrite() error }); ok {
			_ = cc.CloseWrite()
		}
	}()
	wg.Wait()
	_ = clientConn.Close()
	_ = targetConn.Close()
}

func (inst *tailnetInstance) handlePlainUpgrade(w http.ResponseWriter, r *http.Request) {
	hostPort := r.Host
	if hostPort == "" {
		hostPort = r.URL.Host
	}
	if _, _, err := net.SplitHostPort(hostPort); err != nil {
		hostPort = net.JoinHostPort(hostPort, "80")
	}

	dialCtx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()

	targetConn, err := inst.ts.Dial(dialCtx, "tcp", hostPort)
	if err != nil {
		http.Error(w, fmt.Sprintf("tsnet dial %s: %v", hostPort, err), http.StatusBadGateway)
		return
	}

	hj, ok := w.(http.Hijacker)
	if !ok {
		_ = targetConn.Close()
		http.Error(w, "hijacking not supported", http.StatusInternalServerError)
		return
	}
	clientConn, buf, err := hj.Hijack()
	if err != nil {
		_ = targetConn.Close()
		return
	}

	outReq := r.Clone(context.Background())
	outReq.RequestURI = ""
	outReq.URL.Scheme = ""
	outReq.URL.Host = ""
	outReq.Header.Del("Proxy-Authorization")
	outReq.Header.Del("Proxy-Connection")
	if err := outReq.Write(targetConn); err != nil {
		_ = clientConn.Close()
		_ = targetConn.Close()
		return
	}

	var clientReader io.Reader = clientConn
	if buf != nil && buf.Reader.Buffered() > 0 {
		clientReader = io.MultiReader(buf.Reader, clientConn)
	}

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, _ = io.Copy(targetConn, clientReader)
		if tc, ok := targetConn.(interface{ CloseWrite() error }); ok {
			_ = tc.CloseWrite()
		}
	}()
	go func() {
		defer wg.Done()
		_, _ = io.Copy(clientConn, targetConn)
		if cc, ok := clientConn.(interface{ CloseWrite() error }); ok {
			_ = cc.CloseWrite()
		}
	}()
	wg.Wait()
	_ = clientConn.Close()
	_ = targetConn.Close()
}

func (m *manager) stopTailnet(req stopTailnetReq) {
	m.mu.Lock()
	inst, ok := m.instances[req.ID]
	if ok {
		delete(m.instances, req.ID)
	}
	m.mu.Unlock()
	if ok {
		inst.stop(req.Logout)
	}
}

func (m *manager) listTailnets() []TailnetSnapshot {
	m.mu.Lock()
	list := make([]*tailnetInstance, 0, len(m.instances))
	for _, inst := range m.instances {
		list = append(list, inst)
	}
	m.mu.Unlock()

	snaps := make([]TailnetSnapshot, 0, len(list))
	for _, inst := range list {
		snaps = append(snaps, inst.getSnapshot())
	}
	return snaps
}

func (m *manager) restartLogin(id string) error {
	m.mu.Lock()
	inst, ok := m.instances[id]
	m.mu.Unlock()
	if !ok {
		return errors.New("tailnet not found")
	}
	lc, err := inst.ts.LocalClient()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(inst.ctx, 15*time.Second)
	defer cancel()
	return lc.StartLoginInteractive(ctx)
}

func (m *manager) closeAll() {
	m.mu.Lock()
	list := make([]*tailnetInstance, 0, len(m.instances))
	for id, inst := range m.instances {
		list = append(list, inst)
		delete(m.instances, id)
	}
	m.mu.Unlock()
	for _, inst := range list {
		inst.stop(false)
	}
}

func (m *manager) handler() http.Handler {
	mux := http.NewServeMux()
	auth := func(next http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			got := r.Header.Get("X-T3-Control-Secret")
			if subtle.ConstantTimeCompare([]byte(got), []byte(m.secret)) != 1 {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			next(w, r)
		}
	}

	mux.HandleFunc("/health", auth(func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, map[string]any{"ok": true})
	}))

	mux.HandleFunc("/dns", auth(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req dnsUpdateReq
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		m.dns.Set(req.Servers)
		if req.InterfaceName != "" || len(req.Addresses) > 0 {
			m.netIf.Set(req.InterfaceName, req.Addresses)
		}
		writeJSON(w, map[string]any{"servers": m.dns.List()})
	}))

	mux.HandleFunc("/tailnets", auth(func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, map[string]any{"tailnets": m.listTailnets()})
	}))

	mux.HandleFunc("/tailnets/start", auth(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req startTailnetReq
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		snap, err := m.startTailnet(req)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		writeJSON(w, snap)
	}))

	mux.HandleFunc("/tailnets/stop", auth(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req stopTailnetReq
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		m.stopTailnet(req)
		writeJSON(w, map[string]any{"ok": true})
	}))

	mux.HandleFunc("/tailnets/login", auth(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		var req struct {
			ID string `json:"id"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if err := m.restartLogin(req.ID); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		writeJSON(w, map[string]any{"ok": true})
	}))

	return mux
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}

func randomSecret() string {
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

func main() {
	dnsFlag := flag.String("dns", "1.1.1.1:53,8.8.8.8:53", "comma-separated upstream DNS servers")
	watchStdin := flag.Bool("watch-stdin", true, "exit when stdin closes")
	flag.Parse()

	log.SetOutput(os.Stderr)
	log.SetFlags(log.Ltime | log.Lmsgprefix)

	var initialDNS []string
	for _, part := range strings.Split(*dnsFlag, ",") {
		if s := strings.TrimSpace(part); s != "" {
			initialDNS = append(initialDNS, s)
		}
	}
	dns := newDNSState(initialDNS)
	installCustomResolver(dns)

	netIf := newNetInterfaceState()
	netmon.RegisterInterfaceGetter(netIf.Interfaces)

	secret := randomSecret()
	mgr := newManager(secret, dns, netIf)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		log.Fatalf("listen control: %v", err)
	}
	controlPort := ln.Addr().(*net.TCPAddr).Port
	srv := &http.Server{Handler: mgr.handler()}

	go func() {
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("control serve: %v", err)
		}
	}()

	readyLine, _ := json.Marshal(map[string]any{
		"controlPort": controlPort,
		"secret":      secret,
	})
	fmt.Printf("READY %s\n", string(readyLine))

	done := make(chan struct{})
	if *watchStdin {
		go func() {
			sc := bufio.NewScanner(os.Stdin)
			for sc.Scan() {
			}
			close(done)
		}()
	}

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGTERM, syscall.SIGINT)

	select {
	case <-done:
	case <-sigCh:
	}

	_ = srv.Close()
	mgr.closeAll()
}
