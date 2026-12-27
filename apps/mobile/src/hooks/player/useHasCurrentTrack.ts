import { usePlayerStore } from '@/hooks/stores/usePlayerStore'

export function useHasCurrentTrack() {
	return usePlayerStore((state) => state.internalTrack !== null)
}

export default useHasCurrentTrack
