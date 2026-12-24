<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onUnmounted } from 'vue'
import { useRoute } from 'vue-router'
import { useStore } from '@/store'
import { secondaryAuthState } from '@/store/secondaryAuth'
import AppSidebar from '@/components/AppSidebar.vue'
import AppTopBar from '@/components/AppTopBar.vue'
import DrawerHost from '@/components/DrawerHost.vue'
import BottomStack from '@/components/cfsmx/BottomStack.vue'

const CommandPalette = defineAsyncComponent(() => import('@/components/CommandPalette.vue'))
const DangerConfirmModal = defineAsyncComponent(() => import('@/components/cfsmx/DangerConfirmModal.vue'))
const SecondaryPasswordModal = defineAsyncComponent(() => import('@/components/cfsmx/SecondaryPasswordModal.vue'))
const DangerTotpPrompt = defineAsyncComponent(() => import('@/components/DangerTotpPrompt.vue'))

const DemoBanner = import.meta.env.VITE_DEMO === 'true'
  ? defineAsyncComponent(() => import('@/demo/DemoBanner.vue'))
  : null

const route = useRoute()
const { state } = useStore()
const bare = computed(() => route.meta.bare === true)

function onPaletteShortcut(e: KeyboardEvent) {
  if (bare.value || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    const target = e.target as HTMLElement | null
    if (!state.paletteOpen && (target?.closest('input,textarea,select,[contenteditable=true]') || document.querySelector('[aria-modal="true"]'))) {
      return
    }
    e.preventDefault()
    state.paletteOpen = !state.paletteOpen
  }
}

onMounted(() => window.addEventListener('keydown', onPaletteShortcut))
onUnmounted(() => window.removeEventListener('keydown', onPaletteShortcut))
</script>

<template>
  <div v-if="bare" class="bare-shell emerald-ambient">
    <component :is="DemoBanner" v-if="DemoBanner" />
    <RouterView />
    <BottomStack />
  </div>

  <div v-else class="shell-root">
    <div class="shell emerald-ambient" data-app-shell>
      <AppSidebar />
      <div class="shell__main">
        <component :is="DemoBanner" v-if="DemoBanner" />
        <AppTopBar />
        <main class="shell__content">
          <RouterView v-slot="{ Component }">
            <Transition name="view-fade" mode="out-in">
              <component :is="Component" />
            </Transition>
          </RouterView>
        </main>
      </div>
    </div>

    <DrawerHost />
    <DangerConfirmModal v-if="state.confirm" />
    <SecondaryPasswordModal v-if="secondaryAuthState.request" />
    <DangerTotpPrompt v-if="state.dangerPrompt" />
    <CommandPalette v-if="state.paletteOpen" />
    <BottomStack />
  </div>
</template>

<style scoped>
.bare-shell {
  display: flex;
  flex-direction: column;
  min-height: 100%;
  height: 100%;
  overflow: hidden;
}
.shell-root {
  height: 100%;
  overflow: hidden;
}
.shell {
  display: flex;
  height: 100%;
  overflow: hidden;
}
.shell__main {
  flex: 1 1 auto;
  min-width: 0;
  max-width: 100%;
  display: flex;
  flex-direction: column;
}
.shell__content {
  flex: 1 1 auto;
  min-width: 0;
  max-width: 100%;
  overflow-y: auto;
  overflow-x: clip;
  -webkit-overflow-scrolling: touch;
}
</style>
