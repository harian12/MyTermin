<script setup lang="ts">
import { Palette, RotateCcw } from 'lucide-vue-next'
import { TERMINAL_THEMES } from '~/composables/useThemes'
import type { CustomTheme } from '~/types/terminal'

const props = defineProps<{
  modelValue?: CustomTheme | null
}>()

const emit = defineEmits<{
  (e: 'update:modelValue', val: CustomTheme): void
}>()

const ANSI_KEYS: { key: keyof CustomTheme['theme']; label: string }[] = [
  { key: 'background', label: 'Background' },
  { key: 'foreground', label: 'Foreground' },
  { key: 'cursor', label: 'Cursor' },
  { key: 'selectionBackground', label: 'Selection' },
  { key: 'black', label: 'Black' },
  { key: 'red', label: 'Red' },
  { key: 'green', label: 'Green' },
  { key: 'yellow', label: 'Yellow' },
  { key: 'blue', label: 'Blue' },
  { key: 'magenta', label: 'Magenta' },
  { key: 'cyan', label: 'Cyan' },
  { key: 'white', label: 'White' },
  { key: 'brightBlack', label: 'Bright Black' },
  { key: 'brightRed', label: 'Bright Red' },
  { key: 'brightGreen', label: 'Bright Green' },
  { key: 'brightYellow', label: 'Bright Yellow' },
  { key: 'brightBlue', label: 'Bright Blue' },
  { key: 'brightMagenta', label: 'Bright Magenta' },
  { key: 'brightCyan', label: 'Bright Cyan' },
  { key: 'brightWhite', label: 'Bright White' }
]

const HEX_RE = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/
const safeHex = (val: string | undefined, fallback: string) => (val && HEX_RE.test(val) ? val : fallback)
const toHex6 = (val: string | undefined): string => {
  const safe = safeHex(val, '#000000')
  return safe.slice(0, 7)
}

const buildTokyoNightColors = (): CustomTheme['theme'] => {
  const base = TERMINAL_THEMES.tokyoNight?.theme || {}
  return {
    background: safeHex(base.background, '#1a1b26'),
    foreground: safeHex(base.foreground, '#c0caf5'),
    cursor: safeHex(base.cursor, '#c0caf5'),
    cursorAccent: safeHex(base.cursorAccent, '#1a1b26'),
    selectionBackground: safeHex(base.selectionBackground, '#33467c'),
    black: safeHex(base.black, '#15161e'),
    red: safeHex(base.red, '#f7768e'),
    green: safeHex(base.green, '#9ece6a'),
    yellow: safeHex(base.yellow, '#e0af68'),
    blue: safeHex(base.blue, '#7aa2f7'),
    magenta: safeHex(base.magenta, '#bb9af7'),
    cyan: safeHex(base.cyan, '#7dcfff'),
    white: safeHex(base.white, '#a9b1d6'),
    brightBlack: safeHex(base.brightBlack, '#414868'),
    brightRed: safeHex(base.brightRed, '#f7768e'),
    brightGreen: safeHex(base.brightGreen, '#9ece6a'),
    brightYellow: safeHex(base.brightYellow, '#e0af68'),
    brightBlue: safeHex(base.brightBlue, '#7aa2f7'),
    brightMagenta: safeHex(base.brightMagenta, '#bb9af7'),
    brightCyan: safeHex(base.brightCyan, '#7dcfff'),
    brightWhite: safeHex(base.brightWhite, '#c0caf5')
  }
}

const theme = computed<CustomTheme>(() => {
  if (props.modelValue) {
    const defaults = buildTokyoNightColors()
    const merged = { ...defaults }
    for (const k of Object.keys(defaults) as (keyof CustomTheme['theme'])[]) {
      merged[k] = safeHex(props.modelValue.theme?.[k], defaults[k])
    }
    return {
      key: 'custom',
      name: props.modelValue.name || 'Custom Theme',
      theme: merged
    }
  }
  return {
    key: 'custom',
    name: 'Custom Theme',
    theme: buildTokyoNightColors()
  }
})

let pendingColorPatch: Partial<CustomTheme['theme']> = {}
let colorDebounceTimer: ReturnType<typeof setTimeout> | null = null

const flushColorPatch = () => {
  if (colorDebounceTimer) {
    clearTimeout(colorDebounceTimer)
    colorDebounceTimer = null
  }
  if (Object.keys(pendingColorPatch).length === 0) return
  const merged = { ...theme.value.theme, ...pendingColorPatch }
  pendingColorPatch = {}
  emit('update:modelValue', {
    ...theme.value,
    theme: merged
  })
}

const patch = (key: keyof CustomTheme['theme'], value: string) => {
  if (!HEX_RE.test(value)) return
  const current = pendingColorPatch[key] ?? theme.value.theme[key]
  // Preserve alpha channel when picking a 6-digit color from <input type="color"> on an 8-digit hex value
  const nextVal = value.length === 7 && current && current.length === 9
    ? `${value}${current.slice(7)}`
    : value
  pendingColorPatch[key] = nextVal
  if (colorDebounceTimer) clearTimeout(colorDebounceTimer)
  colorDebounceTimer = setTimeout(flushColorPatch, 60)
}

onBeforeUnmount(() => {
  flushColorPatch()
})

const patchName = (name: string) => {
  flushColorPatch()
  emit('update:modelValue', { ...theme.value, name })
}

const resetToTokyoNight = () => {
  if (colorDebounceTimer) {
    clearTimeout(colorDebounceTimer)
    colorDebounceTimer = null
  }
  pendingColorPatch = {}
  emit('update:modelValue', {
    key: 'custom',
    name: 'Tokyo Night (Custom)',
    theme: buildTokyoNightColors()
  })
}

// Hitung rasio kontras WCAG 2.1 antara foreground dan background
const relativeLuminance = (hex: string): number => {
  const clean = toHex6(hex).slice(1)
  const channels = [0, 2, 4].map((offset) => {
    const c = parseInt(clean.slice(offset, offset + 2), 16) / 255
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!
}

const contrastInfo = computed(() => {
  const l1 = relativeLuminance(theme.value.theme.foreground)
  const l2 = relativeLuminance(theme.value.theme.background)
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  const ratio = (lighter + 0.05) / (darker + 0.05)
  const level = ratio >= 7 ? 'AAA' : ratio >= 4.5 ? 'AA' : ratio >= 3 ? 'AA Large' : 'Rendah'
  return { ratio: ratio.toFixed(2), level, isLow: ratio < 4.5 }
})
</script>

<template>
  <div class="space-y-2.5">
    <div class="flex items-center gap-2">
      <UiInput
        :model-value="theme.name"
        class="h-8 flex-1 text-xs"
        placeholder="Nama tema"
        @update:model-value="patchName($event as string)"
      />
      <UiTooltip text="Kembalikan ke Tokyo Night" side="bottom" class="shrink-0">
        <UiButton
          variant="ghost"
          size="sm"
          class="h-8 shrink-0 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
          @click="resetToTokyoNight"
        >
          <RotateCcw class="h-3 w-3" />
          <span>Reset</span>
        </UiButton>
      </UiTooltip>
    </div>

    <!-- Preview -->
    <div
      class="rounded-md border border-border/50 p-2.5 font-mono text-[11px]"
      :style="{ background: theme.theme.background, color: theme.theme.foreground }"
    >
      <p class="mb-1 opacity-75">
        Preview — kontras WCAG {{ contrastInfo.ratio }}:1
        <span :class="contrastInfo.isLow ? 'text-amber-400 font-semibold' : 'text-emerald-400'">
          ({{ contrastInfo.level }})
        </span>
      </p>
      <p>
        <span :style="{ color: theme.theme.red }">error</span>
        <span :style="{ color: theme.theme.green }">success</span>
        <span :style="{ color: theme.theme.yellow }">warning</span>
        <span :style="{ color: theme.theme.blue }">info</span>
      </p>
      <p class="mt-1">
        <span :style="{ color: theme.theme.magenta }">fn</span>
        <span> main</span>
        <span :style="{ color: theme.theme.cyan }">() {'{'}</span>
        <span :style="{ color: theme.theme.brightWhite }"> println</span>
        <span :style="{ color: theme.theme.brightBlack }">(</span>
        <span :style="{ color: theme.theme.brightGreen }">"hello"</span>
        <span :style="{ color: theme.theme.brightBlack }">);</span>
        <span :style="{ color: theme.theme.cyan }"> {'}'}</span>
      </p>
      <p class="mt-1" :style="{ background: theme.theme.selectionBackground, padding: '0 4px', display: 'inline-block' }">
        selection
      </p>
    </div>

    <div class="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
      <label
        v-for="item in ANSI_KEYS"
        :key="item.key"
        class="flex items-center gap-1.5 rounded border border-border/50 bg-muted/10 px-1.5 py-1"
      >
        <input
          type="color"
          class="h-5 w-5 shrink-0 cursor-pointer rounded border border-border/50 bg-transparent p-0"
          :value="toHex6(theme.theme[item.key])"
          @input="patch(item.key, ($event.target as HTMLInputElement).value)"
        >
        <span class="min-w-0 flex-1 truncate text-[10px] text-muted-foreground">{{ item.label }}</span>
        <span class="shrink-0 font-mono text-[9px] text-foreground/50">{{ theme.theme[item.key] }}</span>
      </label>
    </div>

    <p class="flex items-center gap-1.5 text-[10px] text-muted-foreground">
      <Palette class="h-3 w-3" />
      Tema ini tersimpan lokal di browser dan bisa diekspor lewat tab Diagnostik.
    </p>
  </div>
</template>
