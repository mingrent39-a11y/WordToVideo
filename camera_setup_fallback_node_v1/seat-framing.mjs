import { resolve } from 'node:path';
import { SHOT_SIZE_FOV } from '../storyboard_node_v1/camera-spec.mjs';

const seatSizes = /^(中全景|中景|中近景|近景)$/u;
const relativeSeat = /课桌|学生桌|桌后|桌沿|桌面|座位|蓝椅/u;
const seatedPose = /坐(?:在|于|到|着|回|好|直|稳|正|姿|下|了下来)|落座|就座|端坐/u;
const deliberatelyFromBehind = /背对镜头|拍背影|过肩|从.{0,8}背后拍/u;
const floorAction = /桌下|桌底|脚边|脚前|脚尖|勾球|踩球/u;

export function inferSeatTargets(shots, viewsByLocation, profiles) {
  const eligibleByLocation = new Map();
  const targets = new Map();
  for (const shot of shots) {
    const camera = shot.opening_camera;
    const [actor] = shot.first_frame?.characters || [];
    if (!camera || !seatSizes.test(camera.shot_size?.trim()) || camera.required_anchors !== undefined
        || !actor?.id || shot.first_frame.characters.length !== 1) continue;
    const position = [actor.state, shot.first_frame.frame_layout, camera.empty_composition ?? camera.composition, camera.angle]
      .filter(Boolean).join('\n');
    if (!seatedPose.test(actor.state) || !relativeSeat.test(position) || deliberatelyFromBehind.test(position)) continue;
    const views = viewsByLocation?.[camera.location_id];
    if (!Array.isArray(views)) continue;
    const profile = views.map(view => typeof view?.image === 'string' && profiles.get(resolve(view.image.trim())))
      .find(item => item?.seats && item.faces);
    if (!profile) continue;
    const seats = Object.entries(profile.seats);
    const matches = seats.filter(([, seat]) => seat.aliases.some(alias => position.includes(alias))).map(([id]) => id);
    const actions = (shot.shot_spec?.shot?.action_sequence || []).map(action => action.action);
    const props = (shot.first_frame.props || []).map(prop => prop.state);
    const subject = {
      shotId: shot.shot_id,
      actorId: actor.id,
      matches,
      showFloor: floorAction.test([actor.state, shot.first_frame.frame_layout, ...props, ...actions].join('\n')),
      moreHeadroom: /站起|起身|举手|抬手/u.test(actions.join('\n')),
    };
    if (!eligibleByLocation.has(camera.location_id)) {
      eligibleByLocation.set(camera.location_id, { seats, subjects: [] });
    }
    eligibleByLocation.get(camera.location_id).subjects.push(subject);
  }

  for (const { seats, subjects } of eligibleByLocation.values()) {
    const evidence = new Map();
    for (const { actorId, matches } of subjects) {
      if (!evidence.has(actorId)) evidence.set(actorId, new Set());
      for (const seat of matches) evidence.get(actorId).add(seat);
    }
    // 仅在恰好两人、两套座位且一人的座位明确时，用另一个座位补齐。
    if (seats.length === 2 && evidence.size === 2) {
      const known = [...evidence.values()].find(matches => matches.size === 1);
      const unknown = [...evidence.values()].find(matches => matches.size === 0);
      if (known && unknown) unknown.add(seats.find(([id]) => !known.has(id))[0]);
    }
    for (const subject of subjects) {
      const matches = subject.matches.length ? subject.matches : [...evidence.get(subject.actorId)];
      if (matches.length === 1) targets.set(subject.shotId, {
        seatId: matches[0], showFloor: subject.showFloor, moreHeadroom: subject.moreHeadroom,
      });
    }
  }
  return targets;
}

export function seatCameraFraming(shot, meta) {
  const seat = meta?.seat_framing;
  if (!seat) return undefined;
  const shotSize = meta.target_shot_size;
  const composition = `${seat.label}是取景中心，后景为${seat.background}。${seat.show_floor
    ? '保留桌腿之间的地面供脚部和道具动作。' : '桌沿在画面下部，桌面以上保留头肩和手势空间。'}`;
  const position = `人物在${seat.label}后居中，面部可见。${seat.show_floor
    ? '上半身和桌下脚边地面同时入画。' : '画面拍到头肩与必要的手势。'}`;
  const oldYaw = shot.opening_camera.yaw_deg;
  const reversed = Number.isFinite(oldYaw) && Math.cos((oldYaw - seat.yaw_deg) * Math.PI / 180) < 0;
  const screenDirection = text => reversed && typeof text === 'string'
    ? text.replace(/画面([左右])/gu, (_, side) => '画面' + (side === '左' ? '右' : '左')) : text;
  return {
    opening_camera: {
      reference_view_id: meta.reference_view_id,
      yaw_deg: seat.yaw_deg,
      shot_size: shotSize,
      fov_deg: SHOT_SIZE_FOV[shotSize],
      angle: seat.angle,
      empty_composition: composition,
    },
    frame_layout: position,
    scene_layout: composition + position,
    character_states: Object.fromEntries(shot.first_frame.characters.map(actor => [actor.id, screenDirection(actor.state)])),
    camera_movement: screenDirection(shot.camera_movement),
  };
}
