// Command server runs the Waymark HTTP service. "server owner-link" makes a
// one-time link that signs a browser in as the owner.
//
// Configuration (environment variables):
//
//	WAYMARK_ADMIN_PASSCODE signing key; also signs the owner in until the first passkey exists
//	WAYMARK_TOKEN_TTL_DAYS  (default 90, range 1..365)
//	WAYMARK_TRUST_FORWARDED_IP trust X-Real-IP for rate-limit keying only when "true"
//	DB_PATH                  SQLite file path        (default ./waymark.db)
//	PORT                     listen port             (default 8080)
//	PUBLIC_BASE_URL          content origin, e.g. https://pages.example.com
//	CONTROL_BASE_URL         control origin for API and browser authorization
package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/Onkarj012/Waymark/internal/browser"
	"github.com/Onkarj012/Waymark/internal/store"
	"github.com/Onkarj012/Waymark/internal/web"
)

func main() {
	if len(os.Args) > 1 {
		if os.Args[1] != "owner-link" {
			log.Fatalf("unknown command %q: run server alone, or server owner-link", os.Args[1])
		}
		if err := ownerLink(os.Args[2:], os.Stdout, browser.Open); err != nil {
			log.Fatalf("owner-link: %v", err)
		}
		return
	}

	dbPath := getenv("DB_PATH", "./waymark.db")
	port := getenv("PORT", "8080")
	tokenTTLDays, err := parseIntEnv("WAYMARK_TOKEN_TTL_DAYS", 90)
	if err != nil {
		log.Fatal(err)
	}

	st, err := store.Open(dbPath)
	if err != nil {
		log.Fatalf("open store: %v", err)
	}
	defer st.Close()

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	go sweepExpired(ctx, st, time.Hour)

	handler, err := web.NewConfigured(st, web.Config{
		AdminPasscode:    os.Getenv("WAYMARK_ADMIN_PASSCODE"),
		PublicBaseURL:    os.Getenv("PUBLIC_BASE_URL"),
		ControlBaseURL:   os.Getenv("CONTROL_BASE_URL"),
		TokenTTLDays:     tokenTTLDays,
		TrustForwardedIP: trustForwardedIPFromEnv(),
	})
	if err != nil {
		log.Fatalf("configure server: %v", err)
	}

	srv := &http.Server{
		Addr:              ":" + port,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	go func() {
		log.Printf("waymark listening on :%s (db=%s)", port, dbPath)
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("server error: %v", err)
		}
	}()

	<-ctx.Done()
	log.Print("shutting down…")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		log.Printf("graceful shutdown failed: %v", err)
	}
}

func trustForwardedIPFromEnv() bool {
	return os.Getenv("WAYMARK_TRUST_FORWARDED_IP") == "true"
}

// sweepExpired periodically deletes expired pages until the context is cancelled.
func sweepExpired(ctx context.Context, st *store.Store, every time.Duration) {
	sweep := func() {
		if n, err := st.DeleteExpired(time.Now()); err != nil {
			log.Printf("expiry sweep: %v", err)
		} else if n > 0 {
			log.Printf("expiry sweep: removed %d page(s)", n)
		}
		if n, err := st.DeleteExpiredAssets(time.Now()); err != nil {
			log.Printf("asset expiry sweep: %v", err)
		} else if n > 0 {
			log.Printf("asset expiry sweep: removed %d asset(s)", n)
		}
		if n, err := st.DeleteExpiredAuth(time.Now()); err != nil {
			log.Printf("auth expiry sweep: %v", err)
		} else if n > 0 {
			log.Printf("auth expiry sweep: removed %d record(s)", n)
		}
		// Every window is far shorter than a day.
		if n, err := st.PruneRateLimits(time.Now().Add(-24 * time.Hour)); err != nil {
			log.Printf("rate-limit sweep: %v", err)
		} else if n > 0 {
			log.Printf("rate-limit sweep: removed %d bucket(s)", n)
		}
	}
	sweep() // run once at startup
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			sweep()
		}
	}
}

func getenv(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

func parseIntEnv(key string, fallback int) (int, error) {
	value := strings.TrimSpace(os.Getenv(key))
	if value == "" {
		return fallback, nil
	}
	parsed, err := strconv.Atoi(value)
	if err != nil {
		return 0, errors.New(key + " must be an integer")
	}
	return parsed, nil
}
