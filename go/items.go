package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"sync"
)

const maxStoredItems = 1000

var errStoreFull = errors.New("item store capacity reached")

type ItemStore interface {
	Ping(context.Context) error
	Create(context.Context, itemInput) (Item, error)
	List(context.Context) ([]Item, error)
	Get(context.Context, string) (Item, bool, error)
	Replace(context.Context, string, itemInput) (Item, bool, error)
	Delete(context.Context, string) (bool, error)
}

type Item struct {
	ID          string `json:"id"`
	Title       string `json:"title"`
	Description string `json:"description"`
}
type strictString string

func (s *strictString) UnmarshalJSON(data []byte) error {
	if bytes.Equal(bytes.TrimSpace(data), []byte("null")) {
		return errors.New("null is not a valid string")
	}
	var out string
	if err := json.Unmarshal(data, &out); err != nil {
		return err
	}
	*s = strictString(out)
	return nil
}

type itemInput struct {
	Title       strictString `json:"title"`
	Description strictString `json:"description"`
}

type MemoryStore struct {
	mu    sync.RWMutex
	items map[string]Item
	order []string
}

func NewMemoryStore() *MemoryStore                { return &MemoryStore{items: make(map[string]Item)} }
func (s *MemoryStore) Ping(context.Context) error { return nil }
func (s *MemoryStore) Create(_ context.Context, input itemInput) (Item, error) {
	item := Item{ID: newID(), Title: string(input.Title), Description: string(input.Description)}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.items) >= maxStoredItems {
		return Item{}, errStoreFull
	}
	s.items[item.ID] = item
	s.order = append(s.order, item.ID)
	return item, nil
}
func (s *MemoryStore) List(context.Context) ([]Item, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	result := make([]Item, 0, len(s.items))
	for _, id := range s.order {
		if item, ok := s.items[id]; ok {
			result = append(result, item)
		}
	}
	return result, nil
}
func (s *MemoryStore) Get(_ context.Context, id string) (Item, bool, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	item, ok := s.items[id]
	return item, ok, nil
}
func (s *MemoryStore) Replace(_ context.Context, id string, input itemInput) (Item, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.items[id]; !ok {
		return Item{}, false, nil
	}
	item := Item{ID: id, Title: string(input.Title), Description: string(input.Description)}
	s.items[id] = item
	return item, true, nil
}
func (s *MemoryStore) Delete(_ context.Context, id string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.items[id]; !ok {
		return false, nil
	}
	delete(s.items, id)
	if idx := slices.Index(s.order, id); idx >= 0 {
		s.order = slices.Delete(s.order, idx, idx+1)
	}
	return true, nil
}
func newID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic("id generation failed")
	}
	return hex.EncodeToString(b[:])
}
