import { generateSeedreamImage, previewSeedreamRequest } from '../shared/seedream.mjs';
import { prepareCameraSetup } from './prompt.mjs';

const settings = config => {
  const model = config.model || 'doubao-seedream-5-0-lite-260128';
  const defaultSize = /seedream/i.test(model) ? '2560x1440' : '1536x1024';
  return { ...config, size: config.size ?? defaultSize };
};

export function previewCameraSetup(input, config = {}) {
  const plan = prepareCameraSetup(input);
  return {
    ...plan.selection,
    meta: plan.meta,
    visual_style: plan.visual_style,
    image_bindings: plan.roles.map(({ image, ...role }) => role),
    request: previewSeedreamRequest(plan, settings(config), true),
  };
}

export async function createCameraSetup(input, config = {}) {
  let plan;
  try {
    plan = prepareCameraSetup(input);
  } catch (error) {
    const status = error.code === 'MISSING_PRIMARY_VIEW' ? 'needs_input' : 'invalid_input';
    return {
      status,
      shot_id: null,
      camera_base_image: null,
      camera_image: null,
      meta: null,
      stage: 'validate',
      issue: error.message,
    };
  }

  const result = await generateSeedreamImage(
    plan,
    { ...settings(config), outputDir: config.outputDir ?? 'runs/camera-setups' },
    {
      dirPrefix: 'camera-',
      basename: 'camera_base',
      label: '机位底图',
      apiKeySetting: 'CAMERA_SETUP_API_KEY',
      singleImage: true,
    },
  );
  if (result.status !== 'succeeded') {
    return {
      ...result,
      ...plan.selection,
      meta: plan.meta,
      camera_base_image: null,
      camera_image: null,
    };
  }
  return {
    status: 'succeeded',
    ...plan.selection,
    meta: plan.meta,
    visual_style: plan.visual_style,
    camera_base_image: result.file_path,
    // 兼容旧编排字段
    camera_image: { file_path: result.file_path },
  };
}
