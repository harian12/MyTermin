<script setup lang="ts">
import { type HTMLAttributes, watch, onBeforeUnmount } from 'vue'
import { cn } from '~/lib/utils'
import { useAppDialog } from '~/composables/useAppDialog'
import { useModalStack } from '~/composables/useModalStack'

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
const { pushModal, removeModal, isTopModal } = useModalStack()
const modalId = `ui-dialog-${Math.random().toString(36).slice(2, 10)}`

const close = () => {
  emit('update:open', false)
}

const handleKeydown = (e: KeyboardEvent) => {
  if (!props.open || !isTopModal(modalId) || appDialog.value.isOpen) return
  if (e.repeat || e.isComposing) return
  if (e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    close()
  }
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      pushModal(modalId, close)
      if (typeof window !== 'undefined') {
        window.addEventListener('keydown', handleKeydown, true)
      }
    } else {
      removeModal(modalId)
      if (typeof window !== 'undefined') {
        window.removeEventListener('keydown', handleKeydown, true)
      }
    }
  },
  { immediate: true }
)

onBeforeUnmount(() => {
  removeModal(modalId)
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', handleKeydown, true)
  }
})
</script>

<template>
  <Teleport to="body">
    <div v-if="open" :class="cn('fixed inset-0 flex items-center justify-center p-4', props.zIndex)">
      <!-- Backdrop -->
      <div
        class="fixed inset-0 bg-black/80 backdrop-blur-sm transition-opacity animate-in fade-in"
        @mousedown.self="close"
      />
      <!-- Modal Content -->
      <div
        role="dialog"
        aria-modal="true"
        :aria-label="title"
        :class="cn(
          'relative z-10 flex flex-col w-full max-w-lg max-h-[85vh] overflow-hidden gap-4 border border-border bg-background p-6 shadow-lg sm:rounded-lg animate-in fade-in zoom-in-95',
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
