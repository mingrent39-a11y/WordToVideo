/**
 * 场景图集风格表。
 *
 * 每个风格只描述"画风"，不描述空间结构——空间几何、物体件数、光向旋转
 * 全部由 scene_layout_node_v1/build.mjs 的四宫格骨架锁死，风格提示词只叠加在
 * 提示词末尾，因此同一风格下不同场景的质感天然同源。
 *
 * 顺序即 auto 模式的优先顺序：新风格排在前面，已有验收基线 minimal_soft 垫底。
 */
export const ATLAS_STYLES = {
  '3d_animation': {
    id: '3d_animation',
    label: '3d动漫风',
    short: '3d动漫风',
    status: 'ready',
    prompt: '高质量 3D 动画电影场景风格（皮克斯/迪士尼式），圆润饱满的体积造型，干净细腻的材质与次表面散射，温暖通透的自然日光，柔和真实的接触阴影，色彩清爽治愈，大幅留白，绝不写实摄影、绝不扁平矢量',
  },
  'watercolor_picture_book': {
    id: 'watercolor_picture_book',
    label: '水彩绘本',
    short: '水彩绘本风',
    status: 'planned',
    prompt: '儿童绘本水彩插画风格，纸张纹理清晰，颜料自然晕染与少量留白，边缘柔和通透，配色温柔克制（低饱和粉彩），光线为柔和的自然漫射光，绝不使用 3D 渲染或摄影质感',
  },
  'flat_vector': {
    id: 'flat_vector',
    label: '扁平矢量插画',
    short: '扁平插画风',
    status: 'planned',
    prompt: '现代扁平矢量插画风格，干净平涂色块，几何化简洁造型，清晰的形状层级与有限配色，无渐变噪点、无写实材质纹理，画面整洁留白，光线用统一的柔和色块明暗表达',
  },
  'minimal_soft': {
    id: 'minimal_soft',
    label: '极简自然光（已验收基线）',
    short: '自然光',
    status: 'ready',
    prompt: '清新柔和的 3D 动画电影场景风格，温暖通透的自然日光与斜射柔和投影，干净细腻的木纹与地面材质，大片留白、色彩清爽治愈',
  },
};

/** auto 模式的风格优先顺序 */
export const STYLE_ORDER = Object.keys(ATLAS_STYLES);

export const PLANNED_STYLES = STYLE_ORDER.filter(id => ATLAS_STYLES[id].status === 'planned');

export function getStyle(id) {
  return ATLAS_STYLES[id] || null;
}

export function stylePrompt(id) {
  return ATLAS_STYLES[id]?.prompt || '';
}
