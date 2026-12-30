<template>
  <div class="tool-call-card">
    <div class="name">{{ toolName }}</div>
    <div class="status">{{ status }}</div>
  </div>
</template>

<script setup lang="ts">
defineProps<{
  toolName: string
  status: 'running' | 'success' | 'error' | 'pending-permission'
}>()
</script>

<style scoped>
.tool-call-card {
  display: flex;
  justify-content: space-between;
  padding: 8px 12px;
  border: 1px solid #e2e8f0;
  border-radius: 8px;
  font-size: 12px;
  background: #f8fafc;
}

.name {
  font-weight: 600;
  color: #334155;
}

.status {
  color: #64748b;
}
</style>