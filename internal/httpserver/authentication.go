package httpserver

import (
	"errors"
	"net/http"
	"strconv"
	"time"

	"cpa-usage-ranking/internal/auth"
	"cpa-usage-ranking/internal/clients"
	"cpa-usage-ranking/internal/network"
	"cpa-usage-ranking/internal/registration"
	"github.com/gin-gonic/gin"
)

const authenticatedClientKey = "cpa-usage-ranking.authenticated-client"

// clientRequestAdmission shares one bounded pre-authentication budget across
// report and withdraw. The source never participates in credential lookup.
func clientRequestAdmission(sourceRequestsPerSecond int) gin.HandlerFunc {
	limiter, err := registration.NewRequestLimiter(registration.RequestLimits{
		SourceRequests: sourceRequestsPerSecond, GlobalRequests: 2048, Window: time.Second, MaxSources: 10000,
	}, nil)
	if err != nil {
		panic(err)
	}
	return func(c *gin.Context) {
		if (c.Request.Method != http.MethodPut || c.FullPath() != reportRoute) &&
			(c.Request.Method != http.MethodPost || c.FullPath() != withdrawRoute) {
			return
		}
		source, err := network.RegistrationSource(c, true)
		if err != nil {
			writeError(c, http.StatusBadRequest, "invalid_source", "Invalid client source")
			return
		}
		if err := limiter.Admit(source); err != nil {
			var limited *registration.LimitError
			if !errors.As(err, &limited) {
				writeError(c, http.StatusInternalServerError, "internal_error", "Internal server error")
				return
			}
			c.Header("Retry-After", strconv.FormatInt(limited.RetryAfterSeconds(), 10))
			writeError(c, http.StatusTooManyRequests, "client_request_rate_limited", "Client requests temporarily limited")
		}
	}
}

// ClientAuthentication is an internal building block, not a login/session API.
func ClientAuthentication(authenticator *auth.Authenticator) gin.HandlerFunc {
	return func(c *gin.Context) {
		client, err := authenticator.Authenticate(c.Request.Context(), c.Request.Header)
		switch {
		case errors.Is(err, auth.ErrInvalidCredential):
			writeInvalidCredential(c)
		case errors.Is(err, clients.ErrWithdrawn):
			writeError(c, http.StatusForbidden, "client_withdrawn", "Client has withdrawn")
		case errors.Is(err, clients.ErrDisabled):
			writeError(c, http.StatusForbidden, "client_disabled", "Client is disabled")
		case err != nil:
			writeError(c, http.StatusInternalServerError, "internal_error", "Internal server error")
		default:
			c.Set(authenticatedClientKey, client)
			c.Next()
		}
	}
}

// AuthenticatedClient reads only middleware-established writer and seat, never input IDs.
func AuthenticatedClient(c *gin.Context) (clients.Writer, bool) {
	value, _ := c.Get(authenticatedClientKey)
	writer, ok := value.(clients.Writer)
	return writer, ok
}

func writeInvalidCredential(c *gin.Context) {
	c.Header("WWW-Authenticate", "Bearer")
	writeError(c, http.StatusUnauthorized, "invalid_credential", "Invalid client credential")
}
