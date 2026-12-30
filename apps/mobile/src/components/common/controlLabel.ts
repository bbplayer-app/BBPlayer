import { semantics } from '@expo/ui/jetpack-compose/modifiers'

export function controlLabel(label: string) {
	return semantics({ contentDescription: label })
}
