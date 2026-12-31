<script setup lang="ts">
import { ref, watch, nextTick, onBeforeUnmount } from 'vue'
import { AlertCircle, HelpCircle, Info, Edit3, X } from 'lucide-vue-next'
import { useAppDialog } from '~/composables/useAppDialog'
import { useModalStack } from '~/composables/useModalStack'

const MODAL_ID = 'app-global-dialog'
const { dialog, dismissAllDialogs } = useAppDialog()
const { pushModal, removeModal, isTopModal } = useModalStack()
const containerRef = ref<HTMLElement | null>(null)
const inputRef = ref<HTMLInputElement | null>(null)

const handleConfirm = () => {
  if (dialog.value.type === 'prompt') {
    dialog.value.resolve(dialog.value.promptValue.trim())
  } else if (dialog.value.type === 'confirm') {
    dialog.value.resolve(true)
  } else {
    dialog.value.resolve(undefined)
  }
}

const handleCancel = () => {
  if (dialog.value.type === 'prompt') {
    dialog.value.resolve(null)
  } else if (dialog.value.type === 'confirm') {
    dialog.value.resolve(false)
  } else {
    dialog.value.resolve(undefined)
  }
}

const handleWindowKeydown = (e: KeyboardEvent) => {
  if (!dialog.value.isOpen || !isTopModal(MODAL_ID)) return
  if (e.repeat || e.isComposing) return
  if (e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    handleCancel()
  } else if (e.key === 'Enter') {
    const target = e.target as HTMLElement | null
    if (target && (target.tagName === 'BUTTON' || target.tagName === 'TEXTAREA')) return
    e.preventDefault()
    e.stopPropagation()
    handleConfirm()
  }
}

const attachKeyListener = () => {
  if (typeof window === 'undefined') return
  window.addEventListener('keydown', handleWindowKeydown, true)
}

const detachKeyListener = () => {
  if (typeof window === 'undefined') return
  window.removeEventListener('keydown', handleWindowKeydown, true)
}

watch(
  () => (dialog.value.isOpen ? dialog.value.dialogId : 0),
  (activeId) => {
    if (activeId > 0) {
      pushModal(MODAL_ID, handleCancel)
      attachKeyListener()
      nextTick(() => {
        if (dialog.value.dialogId !== activeId || !dialog.value.isOpen) return
        if (dialog.value.type === 'prompt') {
          inputRef.value?.focus()
          inputRef.value?.select()
        } else {
          containerRef.value?.focus()
        }
      })
    } else {
      removeModal(MODAL_ID)
      detachKeyListener()
    }
  },
  { immediate: true }
)

onBeforeUnmount(() => {
  removeModal(MODAL_ID)
  detachKeyListener()
  dismissAllDialogs()
})
</script>

<template>
  <Teleport to="body">
    <div
      v-if="dialog.isOpen"
      class="fixed inset-0 z-[200] bg-black/75 backdrop-blur-xs flex items-center justify-center p-4 font-sans select-none"
      @mousedown.self="handleCancel"
    >
      <div
        ref="containerRef"
        role="dialog"
        aria-modal="true"
        :aria-label="dialog.title"
        tabindex="-1"
        class="bg-[#181924] border border-border/90 rounded-xl p-5 max-w-md w-full shadow-2xl space-y-4 animate-in zoom-in-95 duration-100 outline-none"
      >
        <!-- Dialog Header -->
        <div class="flex items-start gap-3">
          <div
            :class="[
              'p-2 rounded-lg flex-shrink-0 mt-0.5',
              dialog.variant === 'destructive' ? 'bg-rose-500/20 text-rose-400' :
              dialog.variant === 'warning' ? 'bg-amber-500/20 text-amber-400' :
              dialog.variant === 'info' ? 'bg-sky-500/20 text-sky-400' : 'bg-primary/20 text-primary'
            ]"
          >
            <AlertCircle v-if="dialog.variant === 'destructive'" class="w-5 h-5" />
            <HelpCircle v-else-if="dialog.type === 'confirm'" class="w-5 h-5" />
            <Edit3 v-else-if="dialog.type === 'prompt'" class="w-5 h-5" />
            <Info v-else class="w-5 h-5" />
          </div>

          <div class="flex-1 min-w-0 pr-1">
            <h4 class="text-sm font-semibold text-foreground tracking-tight">{{ dialog.title }}</h4>
            <p class="text-xs text-muted-foreground mt-1 whitespace-pre-wrap leading-relaxed">
              {{ dialog.message }}
            </p>
          </div>

          <button
            class="p-1 hover:bg-white/10 rounded-md text-muted-foreground hover:text-foreground transition-colors flex-shrink-0"
            aria-label="Tutup dialog"
            @click="handleCancel"
          >
            <X class="w-4 h-4" />
          </button>
        </div>

        <!-- Prompt Input Field -->
        <div v-if="dialog.type === 'prompt'" class="pt-1">
          <input
            ref="inputRef"
            v-model="dialog.promptValue"
            type="text"
            :placeholder="dialog.promptPlaceholder"
            class="w-full bg-[#0d0e14] border border-border/80 focus:border-primary rounded-lg px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground outline-none font-mono transition-colors"
          />
        </div>

        <!-- Dialog Action Buttons -->
        <div class="flex items-center justify-end gap-2 pt-2 border-t border-border/40">
          <button
            v-if="dialog.type !== 'alert'"
            class="px-3 py-1.5 rounded-lg bg-muted text-foreground text-xs font-medium hover:bg-muted/80 transition-colors"
            @click="handleCancel"
          >
            {{ dialog.cancelText || 'Batal' }}
          </button>

          <button
            :class="[
              'px-4 py-1.5 rounded-lg text-xs font-semibold transition-colors shadow-sm',
              dialog.variant === 'destructive'
                ? 'bg-destructive text-destructive-foreground hover:bg-destructive/90'
                : 'bg-primary text-primary-foreground hover:bg-primary/90'
            ]"
            @click="handleConfirm"
          >
            {{ dialog.confirmText || 'OK' }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>
