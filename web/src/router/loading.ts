import { ref } from 'vue'

/** 全局路由切换进度条状态（供 router 与 App.vue 共享，避免循环依赖） */
export const routeLoading = ref(false)
