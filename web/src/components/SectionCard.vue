<script setup lang="ts">
defineProps<{ title: string; note?: string }>()
</script>

<template>
  <section class="card sec">
    <header class="sec__head">
      <div class="sec__heading">
        <h3 class="sec__title">{{ title }}</h3>
        <span v-if="note" class="sec__note">{{ note }}</span>
      </div>
      <slot name="action" />
    </header>
    <slot />
  </section>
</template>

<style scoped>
.sec { overflow: hidden; }
.sec__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 13px 16px;
  border-bottom: 1px solid var(--border-subtle);
}
.sec__head > :not(.sec__heading) {
  flex-shrink: 0;
}
.sec__heading {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  column-gap: 10px;
  row-gap: 3px;
}
.sec__title {
  margin: 0;
  flex: 0 0 auto;
  max-width: 100%;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.4;
  text-wrap: balance;
}
.sec__note {
  flex: 0 1 auto;
  min-width: 0;
  font-size: 12px;
  line-height: 1.45;
  color: var(--text-tertiary);
}

@media (max-width: 767px) {
  .sec__head { flex-wrap: wrap; row-gap: 8px; padding: 12px 14px; }
}
</style>
