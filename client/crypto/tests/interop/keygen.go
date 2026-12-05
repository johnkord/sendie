// Test-only: emit a disposable ML-DSA certificate/key to the native parent test.
package main

import (
	"crypto/mldsa"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"errors"
	"log"
	"math/big"
	"os"
	"time"
)

func run() error {
	out, err := os.Stdout.Stat()
	if err != nil {
		return err
	}
	if len(os.Args) != 2 || os.Args[1] != "keygen" || out.Mode()&(os.ModeNamedPipe|os.ModeSocket) == 0 {
		return errors.New("key generation requires a private parent-process pipe")
	}
	key, err := mldsa.GenerateKey(mldsa.MLDSA65())
	if err != nil {
		return err
	}
	now := time.Now()
	leaf := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "Disposable Sendie test"},
		NotBefore: now.Add(-time.Minute), NotAfter: now.Add(time.Hour), KeyUsage: x509.KeyUsageDigitalSignature,
	}
	cert, err := x509.CreateCertificate(rand.Reader, leaf, leaf, key.Public(), key)
	if err != nil {
		return err
	}
	private, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(struct{ Cert, Key []byte }{cert, private})
}

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
