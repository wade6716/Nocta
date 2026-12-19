// src/api/embyClient.ts
// 兼容 barrel：按领域拆分至 src/api/emby/*，保持全仓既有导入路径 100% 兼容。

export * from './emby/userAgent';
export * from './emby/types';
export * from './emby/headers';
export * from './emby/images';
export * from './emby/streams';
export * from './emby/playbackReport';
export * from './emby/media';
export * from './emby/search';
