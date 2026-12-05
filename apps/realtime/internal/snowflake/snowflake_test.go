package snowflake

import (
	"strconv"
	"sync"
	"testing"
	"time"
)

func TestIdsAreUniqueAndIncreasing(t *testing.T) {
	g := NewGenerator(7)
	var mu sync.Mutex
	seen := map[string]bool{}
	var wg sync.WaitGroup
	for w := 0; w < 8; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 5000; i++ {
				id := g.Next()
				mu.Lock()
				if seen[id] {
					t.Errorf("duplicate %s", id)
				}
				seen[id] = true
				mu.Unlock()
			}
		}()
	}
	wg.Wait()

	prev := int64(-1)
	for i := 0; i < 1000; i++ {
		n, _ := strconv.ParseInt(g.Next(), 10, 64)
		if n <= prev {
			t.Fatalf("%d after %d", n, prev)
		}
		prev = n
		if (n>>sequenceBits)&MaxWorker != 7 {
			t.Fatalf("worker bits of %d", n)
		}
	}
}

func TestDifferentWorkersNeverCollide(t *testing.T) {
	frozen := time.Now()
	a, b := NewGenerator(1), NewGenerator(2)
	a.now = func() time.Time { return frozen }
	b.now = func() time.Time { return frozen }
	if a.Next() == b.Next() {
		t.Fatal("same id from two workers in the same ms")
	}
}

func TestClockStepBackWaitsInsteadOfReusing(t *testing.T) {
	now := time.Now()
	g := NewGenerator(3)
	g.now = func() time.Time { return now }
	first := g.Next()
	calls := 0
	g.now = func() time.Time {
		calls++
		if calls == 1 {
			return now.Add(-2 * time.Millisecond)
		}
		return now.Add(time.Millisecond)
	}
	if second := g.Next(); second <= first && len(second) == len(first) {
		t.Fatalf("%s after %s", second, first)
	}
}
