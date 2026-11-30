package main

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func buildFixtureZip(t *testing.T, entries map[string][]byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, content := range entries {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write(content); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestParseSetupArgsModesAndValidation(t *testing.T) {
	opts, err := parseSetupArgs([]string{"--silent", "--mode=essential", "--components=CompatNVENC"})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !opts.silent || opts.mode != "Essential" || opts.components != "CompatNVENC" {
		t.Fatalf("unexpected options: %+v", opts)
	}
	if _, err := parseSetupArgs([]string{"--mode=invalid"}); err == nil {
		t.Fatal("expected error for invalid mode")
	}
	if _, err := parseSetupArgs([]string{"--components=UnknownPkg"}); err == nil {
		t.Fatal("expected error for unknown component")
	}
}

func TestUnpackAndVerifyDetectsTamperingAndExtraFiles(t *testing.T) {
	appFile := []byte("atlas-dist-index")
	psFile := []byte("# installer script")
	fuente := sha256Hex(appFile) + "  dist/index.html\n"
	scripts := sha256Hex(psFile) + "  Instalar_ATLAS.ps1\n"

	archive := buildFixtureZip(t, map[string][]byte{
		"JMC_Studio_ATLAS/dist/index.html": appFile,
		"Instalar_ATLAS.ps1":               psFile,
		"SHA256_FUENTE.txt":                []byte(fuente),
		"SHA256_SCRIPTS.txt":               []byte(scripts),
	})

	dst := t.TempDir()
	if err := unpackBytes(archive, dst); err != nil {
		t.Fatalf("unpack failed: %v", err)
	}
	if err := verify(dst); err != nil {
		t.Fatalf("verify failed on clean fixture: %v", err)
	}

	// Tamper with an extracted script -> must fail SHA256_SCRIPTS.txt verification
	if err := os.WriteFile(filepath.Join(dst, "Instalar_ATLAS.ps1"), []byte("# tampered"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := verify(dst); err == nil || !strings.Contains(err.Error(), "alterado") {
		t.Fatalf("expected script tamper error, got: %v", err)
	}

	// Restore script, inject unmanifested file in JMC_Studio_ATLAS -> must fail completeness check
	if err := os.WriteFile(filepath.Join(dst, "Instalar_ATLAS.ps1"), psFile, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dst, "JMC_Studio_ATLAS/dist/rogue.js"), []byte("bad"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := verify(dst); err == nil || !strings.Contains(err.Error(), "no incluido") {
		t.Fatalf("expected extra file error, got: %v", err)
	}
}

func TestUnpackRejectsPathTraversal(t *testing.T) {
	archive := buildFixtureZip(t, map[string][]byte{
		"../escape.txt": []byte("evil"),
	})
	if err := unpackBytes(archive, t.TempDir()); err == nil {
		t.Fatal("expected zip-slip path traversal to be rejected")
	}
}
