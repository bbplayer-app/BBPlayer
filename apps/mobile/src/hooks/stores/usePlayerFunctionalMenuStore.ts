import { create } from 'zustand'

interface PlayerFunctionalMenuState {
	isVisible: boolean
	setVisible: (visible: boolean) => void
}

export const usePlayerFunctionalMenuStore = create<PlayerFunctionalMenuState>(
	(set) => ({
		isVisible: false,
		setVisible: (isVisible) => set({ isVisible }),
	}),
)
