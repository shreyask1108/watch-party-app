import { create } from 'zustand';

/** One transient message, e.g. "This party has ended" after leaving a room. */
export const useToast = create<{ message: string | null; show(m: string): void; clear(): void }>((set) => ({
  message: null,
  show: (message) => set({ message }),
  clear: () => set({ message: null }),
}));
