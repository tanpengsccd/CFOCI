import { readonly } from 'vue'
import { LIFECYCLE } from '@/lib/lifecycle'
import {
  state,
  accountById,
  visibleInstances,
  filteredInstances,
  matchesGlobalFilters,
  transitioning,
  allRegions,
  countByFilter,
  nextColorIndex,
  toggleAccountFilter,
  selectAllAccounts,
  toggleSelection,
  toggleRegionFilter,
  clearRegionFilter,
  type Density,
  type StateFilter
} from './state'
import { toast, toastError, dismissToast, ask, openDrawer, closeDrawer, closeDrawerIf } from './ui'
import {
  loadAll,
  loadAccounts,
  loadInstances,
  refreshInstances,
  loadStatus,
  loadJobs,
  updateOptions
} from './data'
import {
  markIpChanged,
  trackJob,
  cancelJob,
  removeJob,
  clearFinishedJobs,
  activeJobCount,
  activeJobsFor
} from './jobs'
import {
  syncNow,
  start,
  stop,
  restart,
  forceStop,
  forceRestart,
  requestStop,
  requestRestart,
  requestForceRestart,
  terminate,
  bulk,
  launchInstance,
  dismissInstanceError
} from './actions'
import {
  startLiveUpdates,
  stopLiveUpdates,
  afterLogin,
  logout,
  onSessionLost
} from './events'
import { useBottomStack, scheduleUndoAction, cancelUndoAction, executeUndoNow } from './bottomStack'
import { requestSecondaryPassword, secondaryAuthState, clearSecondaryAuth } from './secondaryAuth'

export type { Density, StateFilter }
export { useBottomStack, scheduleUndoAction, cancelUndoAction, executeUndoNow }
export { requestSecondaryPassword, secondaryAuthState, clearSecondaryAuth }

export function useStore() {
  return {
    state,
    options: state.options,
    accountById,
    visibleInstances,
    filteredInstances,
    matchesGlobalFilters,
    transitioning,
    allRegions,
    countByFilter,
    nextColorIndex,

    toast,
    toastError,
    dismissToast,
    ask,
    openDrawer,
    closeDrawer,
    closeDrawerIf,
    markIpChanged,
    scheduleUndoAction,
    cancelUndoAction,
    executeUndoNow,
    requestSecondaryPassword,

    loadAll,
    loadAccounts,
    loadInstances,
    refreshInstances,
    loadStatus,
    syncNow,
    startLiveUpdates,
    stopLiveUpdates,

    trackJob,
    cancelJob,
    removeJob,
    clearFinishedJobs,
    loadJobs,
    activeJobCount,
    activeJobsFor,

    start,
    stop,
    restart,
    forceStop,
    forceRestart,
    requestStop,
    requestRestart,
    requestForceRestart,
    terminate,
    bulk,
    launchInstance,
    dismissInstanceError,

    toggleAccountFilter,
    selectAllAccounts,
    toggleSelection,
    toggleRegionFilter,
    clearRegionFilter,
    updateOptions,
    afterLogin,
    logout,
    onSessionLost
  }
}

export const LIFECYCLE_META = readonly(LIFECYCLE)
