<script setup lang="ts">
import { type HTMLAttributes, watch, onBeforeUnmount } from 'vue'
import { cn } from '~/lib/utils'
import { useAppDialog } from '~/composables/useAppDialog'

interface Props {
  open: boolean
  title?: string
  description?: string
  class?: HTMLAttributes['class']
  zIndex?: string
}

const props = withDefaults(defineProps<Props>(), {
  zIndex: 'z-[150]'
})
const emit = defineEmits<{
  (e: 'update:open', val: boolean): void
}>()

const { dialog: appDialog } = useAppDialog()

const close = () => {
  emit('update:open', false)
}

const handleKeydown = (e: KeyboardEvent) => {
  if (!props.open) return
  if (e.key === 'Escape') {
    if (appDialog.value.isOpen) return
    e.preventDefault()
    close()
  }
}

watch(
  () => props.open,
  (isOpen) => {
    if (typeof window === 'undefined') return
    if (isOpen) {
      window.addEventListener('keydown', handleKeydown)
    } else {
      window.removeEventListener('keydown', handleKeydown)
    }
  },
  { immediate: true }
)

onBeforeUnmount(() => {
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', handleKeydown)
  }
})
</script>

<template>
  <Teleport to="body">
    <div v-if="open" :class="cn('fixed inset-0 flex items-center justify-center p-4', props.zIndex)">
      <!-- Backdrop -->
      <div
        class="fixed inset-0 bg-black/80 backdrop-blur-sm transition-opacity animate-in fade-in"
        @click="close"
      />
      <!-- Modal Content -->
      <div
        role="dialog"
        aria-modal="true"
        :aria-label="title"
        :class="cn(
          'relative flex flex-col w-full max-w-lg max-h-[85vh] overflow-hidden gap-4 border border-border bg-background p-6 shadow-lg sm:rounded-lg animate-in fade-in zoom-in-95',
          props.zIndex,
          props.class
        )"
      >
        <div v-if="title || description" class="flex flex-col space-y-1.5 text-center sm:text-left shrink-0">
          <h2 v-if="title" class="text-lg font-semibold leading-none tracking-tight">
            {{ title }}
          </h2>
          <p v-if="description" class="text-sm text-muted-foreground">
            {{ description }}
          </p>
        </div>
        <div class="overflow-y-auto min-h-0">
          <slot />
        </div>
        <div v-if="$slots.footer" class="flex flex-col-reverse sm:flex-row sm:justify-end sm:space-x-2 shrink-0">
          <slot name="footer" />
        </div>
      </div>
    </div>
  </Teleport>
</template>
