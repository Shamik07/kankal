package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

func TestMemoryStoreDeleteCompactsOrderAndStaysBounded(t *testing.T) {
	store := NewMemoryStore()
	ctx := context.Background()
	for range 1500 {
		item, err := store.Create(ctx, itemInput{Title: "ephemeral", Description: "tmp"})
		if err != nil {
			t.Fatalf("create failed: %v", err)
		}
		deleted, err := store.Delete(ctx, item.ID)
		if err != nil || !deleted {
			t.Fatalf("delete failed: deleted=%v err=%v", deleted, err)
		}
	}
	if len(store.order) != 0 {
		t.Fatalf("expected order slice to compact to 0, got %d", len(store.order))
	}
	items, err := store.List(ctx)
	if err != nil || len(items) != 0 {
		t.Fatalf("expected empty list, got len=%d err=%v", len(items), err)
	}
}

func TestMemoryStoreConcurrentContention(t *testing.T) {
	store := NewMemoryStore()
	ctx := context.Background()
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 50 {
				item, err := store.Create(ctx, itemInput{Title: "concurrent", Description: "race"})
				if err != nil {
					t.Errorf("create: %v", err)
					return
				}
				if _, err := store.List(ctx); err != nil {
					t.Errorf("list: %v", err)
					return
				}
				if _, err := store.Delete(ctx, item.ID); err != nil {
					t.Errorf("delete: %v", err)
					return
				}
			}
		}()
	}
	wg.Wait()
	if len(store.order) != 0 {
		t.Fatalf("expected 0 remaining entries, got %d", len(store.order))
	}
}

func TestNullDescriptionRejectedAndTrailingOversizedBodyReturns413(t *testing.T) {
	token := "secret-that-is-at-least-32-characters"
	router := NewRouter(token, NewMemoryStore())

	nullReq := httptest.NewRequest(http.MethodPost, "/api/items", strings.NewReader(`{"title":"Ok","description":null}`))
	nullReq.Header.Set("Authorization", "Bearer "+token)
	nullRec := httptest.NewRecorder()
	router.ServeHTTP(nullRec, nullReq)
	if nullRec.Code != http.StatusBadRequest {
		t.Fatalf("null description: got %d, want 400", nullRec.Code)
	}

	// Valid JSON object followed by >1 MiB trailing garbage must still return 413, not 400.
	oversized := `{"title":"Ok"}` + strings.Repeat(" ", maxBodyBytes+64) + `{}`
	bigReq := httptest.NewRequest(http.MethodPost, "/api/items", strings.NewReader(oversized))
	bigReq.Header.Set("Authorization", "Bearer "+token)
	bigRec := httptest.NewRecorder()
	router.ServeHTTP(bigRec, bigReq)
	if bigRec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("trailing oversized body: got %d, want 413", bigRec.Code)
	}
}
