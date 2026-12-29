import { requireOptionalNativeModule } from 'expo'

interface WaveformModule {
	extractProgressiveAsync?: (
		uri: string,
		durationMs: number,
		bins: number,
		id: string,
	) => Promise<number[]>
	cancelExtraction(id: string): void
	addListener(
		event: 'onWaveformProgress',
		listener: (event: { id: string; offset: number; values: number[] }) => void,
	): { remove: () => void }
	extractAsync(uri: string, durationMs: number, bins: number): Promise<number[]>
}

export const BBPlayerWaveform =
	requireOptionalNativeModule<WaveformModule>('BBPlayerWaveform')
