import { usePlayerStore } from '@/hooks/stores/usePlayerStore'

export function useCurrentTrackSource() {
	return usePlayerStore((state) => state.internalTrack?.source)
}

export default useCurrentTrackSource
