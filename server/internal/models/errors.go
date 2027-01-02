package models

import "errors"

// ErrNotFound is a sentinel error returned when a requested entity does not
// exist. It lives here, not in store, so packages store depends on in tests
// (auth, through testutil) can match it too.
var ErrNotFound = errors.New("not found")
