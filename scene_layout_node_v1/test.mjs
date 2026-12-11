import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  deriveSceneLayout, SCHEMA_VERSION, SCENE_TYPES, KIND_CATALOG, DIRECTIONS,
} from './node.mjs';
import { layoutToManifest, layoutsToManifests } from './from_layout.mjs';
import { analyzeManifest } from './geometry.mjs';
import { deriveMinimalManifest } from './derive.mjs';
import { buildMinimalGridPrompt } from './build.mjs';

const example = JSON.parse(await readFile(new URL('./input.example.json', import.meta.url), 'utf8'));
const clone = value => JSON.parse(JSON.stringify(value));
const build = mutate => {
  const input = clone(example);
  if (mutate) mutate(input);
  return deriveSceneLayout(input);
};
const first = out => out.locations[0];
const findByKind = (loc, kind) => loc.objects.filter(o => o.kind === kind);

/* ========================= 一、基础教室契约 ========================= */

test('示例输入：教室清单与 space 结构正确（schema 2.0）', () => {
  const out = build();
  assert.equal(out.status, 'ready');
  assert.equal(out.schema_version, SCHEMA_VERSION);
  assert.equal(out.locations.length, 1);

  const loc = first(out);
  assert.equal(loc.location_id, 'classroom');
  assert.equal(loc.type, 'classroom');
  assert.equal(loc.type_confidence, 'exact');
  assert.deepEqual(loc.identity_tokens, ['讲台', '黑板']);

  // space 外壳完整
  assert.equal(loc.space.enclosure, 'enclosed');
  assert.equal(loc.space.scale, 'room');
  assert.equal(loc.space.front_direction, 'north');
  assert.equal(loc.space.overhead.kind, 'ceiling');
  assert.equal(loc.space.boundaries.north.kind, 'wall');
  assert.equal(loc.space.ground_zones.length, 1);
  assert.equal(loc.space.ground_zones[0].id, 'main_floor');

  // 地图占西墙 → 门被挤到南墙
  const edgeBySlot = Object.fromEntries(
    loc.objects.filter(o => o.slot.startsWith('edge:')).map(o => [o.slot, o.kind]),
  );
  assert.equal(edgeBySlot['edge:north'], 'blackboard');
  assert.equal(edgeBySlot['edge:east'], 'window');
  assert.equal(edgeBySlot['edge:west'], 'world_map');
  assert.equal(edgeBySlot['edge:south'], 'door');

  // 门挪位后 id 与位置一致
  const door = findByKind(loc, 'door')[0];
  assert.equal(door.id, 'door_south');
  assert.equal(door.slot, 'edge:south');

  // 两扇窗用 count 表达
  const win = findByKind(loc, 'window')[0];
  assert.equal(win.count, 2);

  // 2 名学生 → 2 张桌 2 把椅，均落在 main_floor 且朝北
  const desks = findByKind(loc, 'desk');
  assert.equal(desks.length, 2);
  assert.ok(desks.every(d => d.slot === 'ground' && d.zone_id === 'main_floor' && d.facing === 'north'));
  assert.equal(findByKind(loc, 'chair').length, 2);
  assert.equal(loc.seats.length, 2);
  assert.equal(findByKind(loc, 'podium').length, 1);
});

test('空课桌被挂到靠窗那张桌，并保留原始 appearance 语义', () => {
  const loc = first(build());
  const empty = loc.state_props.find(p => p.id === 'empty_desk');
  assert.ok(empty, '应保留 empty_desk 状态道具');
  const desk = loc.objects.find(o => o.id === empty.expressed_by);
  assert.ok(desk.position_tags.includes('near_window'), `应挂到靠窗桌，实际 ${desk.position_tags}`);
  assert.match(empty.state, /靠窗/, '应保留道具说明');
});

test('座位的 position_tags 两两不同', () => {
  const loc = first(build());
  const keys = loc.seats.map(s => `${s.zone_id}|${s.position_tags.join('|')}`);
  assert.equal(new Set(keys).size, keys.length);
});

test('被剧情引用的道具保留，未引用道具丢弃并警告', () => {
  const out = build(input => {
    input.outline.props.items.push({
      id: 'poster_x', name: '走廊海报', placement: 'in_scene',
      location_id: 'classroom', needs_reference_image: false,
    });
  });
  const loc = first(out);
  assert.ok(!loc.objects.some(o => o.id === 'prop_poster_x'));
  assert.ok(out.warnings.some(w => w.includes('走廊海报')));
});

test('held_by_character 的道具不进入场景清单', () => {
  const loc = first(build());
  assert.ok(!loc.objects.some(o => o.source === 'prop:english_textbook'));
  assert.ok(!loc.objects.some(o => o.source === 'prop:football'));
});

/* ========================= 二、户外与半开放空间 ========================= */

test('操场（open）：输出天空、跑道/草坪分区、四向地标与球门朝向，不出现门窗课桌天花板', () => {
  const out = build(input => {
    input.outline.locations.items = [{
      id: 'playground', name: '学校标准田径操场', is_primary: true,
      time_of_day: '上午晴朗', visual_detail: '红褐色跑道与翠绿草坪',
    }];
    input.outline.props.items = [];
    input.outline.story_beats.items = [{ visual_action: '孩子们在跑道上跑步。' }];
    input.location_ids = ['playground'];
  });
  assert.equal(out.status, 'ready');
  const loc = first(out);
  assert.equal(loc.type, 'playground');
  assert.equal(loc.space.enclosure, 'open');
  assert.equal(loc.space.scale, 'exterior');
  assert.equal(loc.space.overhead.kind, 'sky');
  assert.equal(loc.complexity.mode, 'minimal_items');
  assert.equal(loc.complexity.surface_style, 'clean_soft_lighting');
  assert.deepEqual(loc.space.ground_zones.map(z => z.id), ['track', 'turf']);
  assert.equal(loc.space.boundaries.north.kind, 'horizon');
  assert.equal(loc.space.boundaries.west.kind, 'horizon');

  const goal = findByKind(loc, 'goal')[0];
  assert.ok(goal);
  assert.equal(goal.slot, 'ground');
  assert.equal(goal.zone_id, 'turf');
  assert.equal(goal.facing, 'south');

  // 最低复杂度：不带教学楼、看台、树林
  assert.ok(loc.objects.length <= 2, `极简操场实体应 ≤2，实际 ${loc.objects.length}`);
  assert.ok(!loc.objects.some(o => ['desk', 'chair', 'door', 'window', 'bleacher', 'building_facade'].includes(o.kind)));
  assert.ok(loc.allowed_terms.includes('天空'));
  assert.ok(loc.allowed_terms.includes('跑道'));
  assert.ok(loc.allowed_terms.includes('草坪'));
  assert.ok(!loc.allowed_terms.includes('天花板'));
  assert.ok(!loc.allowed_terms.includes('墙面'));
});

test('足球场与篮球场（open · 最低复杂度）：仅保留单一核心地标即可一眼识别', () => {
  const out = build(input => {
    input.outline.locations.items = [
      { id: 'soccer', name: '学校足球场', is_primary: true, time_of_day: '上午' },
      { id: 'bball', name: '室外篮球场', is_primary: false, time_of_day: '下午' },
    ];
    input.outline.props.items = [];
    input.outline.story_beats.items = [];
    delete input.location_ids;
  });
  assert.equal(out.status, 'ready');
  const soccer = out.locations.find(l => l.location_id === 'soccer');
  const bball = out.locations.find(l => l.location_id === 'bball');

  assert.equal(soccer.type, 'soccer_field');
  assert.equal(soccer.objects.length, 1);
  assert.equal(soccer.objects[0].kind, 'goal');
  assert.equal(soccer.space.ground_zones[0].kind, 'turf');

  assert.equal(bball.type, 'basketball_court');
  assert.equal(bball.objects.length, 1);
  assert.equal(bball.objects[0].kind, 'basketball_hoop');
  assert.equal(bball.space.ground_zones[0].kind, 'court');
});

test('舞台与厨房（enclosed · 少物高留白）：实体精简且桌面台面完全留白', () => {
  const out = build(input => {
    input.outline.locations.items = [
      { id: 'stage_1', name: '学校礼堂舞台', is_primary: true, time_of_day: '白天' },
      { id: 'kitchen_1', name: '整洁的家庭厨房', is_primary: false, time_of_day: '上午' },
    ];
    input.outline.props.items = [];
    input.outline.story_beats.items = [];
    delete input.location_ids;
  });
  assert.equal(out.status, 'ready');
  const stage = out.locations.find(l => l.location_id === 'stage_1');
  const kitchen = out.locations.find(l => l.location_id === 'kitchen_1');
  assert.equal(stage.type, 'stage');
  assert.ok(stage.objects.some(o => o.kind === 'curtain'));
  assert.ok(stage.objects.some(o => o.kind === 'stage_platform'));
  assert.equal(kitchen.type, 'kitchen');
  assert.ok(kitchen.objects.some(o => o.kind === 'range_hood'));
  assert.ok(kitchen.objects.some(o => o.kind === 'counter'));
  assert.ok(kitchen.objects.some(o => o.kind === 'stove'));
});

test('公园（open）：核心词匹配保留「木质长椅」和「蓝色项圈与名牌」，且不生成独立椅子', () => {
  const out = build(input => {
    input.outline.locations.items = [{
      id: 'school_park_bench', name: '校园小公园林荫长椅旁', is_primary: true,
      time_of_day: '金色傍晚', visual_detail: '落叶小径与灌木',
    }];
    input.outline.props.items = [
      { id: 'wooden_bench', name: '木质长椅', appearance: '深色木质双人长椅', placement: 'in_scene', location_id: 'school_park_bench' },
      { id: 'blue_collar', name: '蓝色项圈与名牌', appearance: '蓝色尼龙项圈配金属名牌', placement: 'in_scene', location_id: 'school_park_bench', needs_reference_image: true },
    ];
    input.outline.story_beats.items = [
      { visual_action: '四人走过公园，Leo 指向长椅下小狗。' },
      { visual_action: '四人蹲下观察项圈。' },
    ];
    input.location_ids = ['school_park_bench'];
  });
  assert.equal(out.status, 'ready');
  const loc = first(out);
  assert.equal(loc.type, 'park');
  assert.equal(loc.space.enclosure, 'open');
  assert.equal(loc.space.overhead.kind, 'sky');

  // 长椅本身坐 2 人，不配独立椅子
  const benches = findByKind(loc, 'bench');
  assert.equal(benches.length, 1);
  assert.equal(benches[0].capacity, 2);
  assert.equal(findByKind(loc, 'chair').length, 0);
  assert.equal(loc.seats.length, 2);
  assert.equal(loc.seats[0].chair_id, undefined);

  // 木质长椅被挂到 bench_1 状态；蓝色项圈属于便携小件，进 transient_props 不焊死在空场底图
  const benchState = loc.state_props.find(p => p.id === 'wooden_bench');
  assert.ok(benchState);
  assert.equal(benchState.expressed_by, 'bench_1');
  assert.ok(!loc.objects.some(o => o.id === 'prop_blue_collar'), '小件临时道具不应进入空场 objects[]');
  assert.ok(loc.transient_props.some(p => p.id === 'blue_collar'));
  assert.ok(loc.allowed_terms.includes('蓝色项圈与名牌'), '剧本仍应允许写到该道具');
  assert.ok(!loc.allowed_terms.includes('剧情道具'), '通用占位名不应进入 allowed_terms');
});

test('in_scene 道具带 baked_in_set: true 时进入空场底图', () => {
  const out = build(input => {
    input.outline.locations.items = [{
      id: 'school_park_bench', name: '校园小公园林荫长椅旁', is_primary: true, time_of_day: '傍晚',
    }];
    input.outline.props.items = [
      { id: 'stone_statue', name: '石雕路标', appearance: '浅灰石质路标牌', placement: 'in_scene', location_id: 'school_park_bench', baked_in_set: true },
    ];
    input.outline.story_beats.items = [{ visual_action: '大家在路标旁停下。' }];
    input.location_ids = ['school_park_bench'];
  });
  const loc = first(out);
  assert.ok(loc.objects.some(o => o.id === 'prop_stone_statue'));
  assert.equal(loc.transient_props.length, 0);
});

test('走廊（semi_open）与校门口（semi_open）结构正确', () => {
  const out = build(input => {
    input.outline.locations.items = [
      { id: 'corridor_1', name: '二楼教学楼走廊', is_primary: true, time_of_day: '课间' },
      { id: 'gate_1', name: '学校大门口', is_primary: false, time_of_day: '放学' },
    ];
    input.outline.props.items = [];
    input.outline.story_beats.items = [];
    delete input.location_ids;
  });
  assert.equal(out.status, 'ready');
  const corridor = out.locations.find(l => l.location_id === 'corridor_1');
  const gate = out.locations.find(l => l.location_id === 'gate_1');
  assert.equal(corridor.space.enclosure, 'semi_open');
  assert.equal(corridor.space.overhead.kind, 'canopy');
  assert.equal(corridor.space.boundaries.east.kind, 'wall');
  assert.equal(corridor.space.boundaries.west.kind, 'wall');
  assert.equal(gate.space.enclosure, 'semi_open');
  assert.equal(gate.space.overhead.kind, 'sky');
  assert.ok(gate.objects.some(o => o.kind === 'gate' && o.slot === 'edge:north'));
});

test('name 优先匹配：教室 visual_detail 里写「窗外红色跑道」不会被误判成操场', () => {
  const out = build(input => {
    input.outline.locations.items[0].visual_detail = '窗外是操场边的绿树、旗杆与远处红色跑道和足球场';
  });
  const loc = first(out);
  assert.equal(loc.type, 'classroom');
  assert.match(loc.evidence.type_match_rule, /matched_by=name/);
});

/* ========================= 三、未识别场景与兜底 ========================= */

test('未收录的场景默认返回 needs_input，并推测围合度给出模板选项', () => {
  const out = build(input => {
    input.outline.locations.items[0] = {
      id: 'beach', name: '阳光海滩', is_primary: true,
      time_of_day: '下午', visual_detail: '金色沙滩与海浪',
    };
    input.outline.props.items = [];
    input.location_ids = ['beach'];
  });
  assert.equal(out.status, 'needs_input');
  assert.ok(out.errors.some(e => e.includes('未命中内置模板') && e.includes('open')));
  assert.equal(first(out).type_confidence, 'unrecognized');
  assert.equal(first(out).space.enclosure, 'open');
});

test('未收录场景可通过 overrides.scene_type 指定内置模板恢复 ready', () => {
  const out = build(input => {
    input.outline.locations.items[0] = {
      id: 'lawn_corner', name: '教学楼后方空地', is_primary: true, time_of_day: '午休',
    };
    input.outline.props.items = [];
    input.location_ids = ['lawn_corner'];
    input.overrides = { lawn_corner: { scene_type: 'park' } };
  });
  assert.equal(out.status, 'ready');
  assert.equal(first(out).type, 'park');
  assert.equal(first(out).type_confidence, 'override');
});

test('未收录场景传 allow_fallback: true 可显式放行并给出兜底警告', () => {
  const out = build(input => {
    input.outline.locations.items[0] = {
      id: 'gym', name: '学校体育馆', is_primary: true, time_of_day: '下午',
    };
    input.outline.props.items = [];
    input.location_ids = ['gym'];
    input.overrides = { gym: { allow_fallback: true } };
  });
  assert.equal(out.status, 'ready');
  assert.equal(first(out).type, 'fallback');
  assert.equal(first(out).type_confidence, 'fallback');
  assert.ok(out.warnings.some(w => w.includes('allow_fallback')));
});

/* ========================= 四、边界上限与 kind↔slot 强校验 ========================= */

test('同一面实墙放宽至 2 个元素时：位置不重叠则通过，重叠则拒绝', () => {
  // 教室北墙 max_objects=2，已有 board_north(center, mid)
  const ok = build(input => {
    input.overrides = {
      classroom: {
        add_objects: [{
          id: 'notice_1', kind: 'notice_board', slot: 'edge:north',
          edge_pos: 'right', elevation: 'mid', appearance: '浅色课程表公告栏',
        }],
      },
    };
  });
  assert.equal(ok.status, 'ready');
  const northObjs = first(ok).objects.filter(o => o.slot === 'edge:north');
  assert.equal(northObjs.length, 2);

  // 同样放 center|mid → 位置重叠报错
  const dup = build(input => {
    input.overrides = {
      classroom: {
        add_objects: [{
          id: 'notice_2', kind: 'notice_board', slot: 'edge:north',
          edge_pos: 'center', elevation: 'mid',
        }],
      },
    };
  });
  assert.equal(dup.status, 'invalid_input');
  assert.ok(dup.errors.some(e => e.includes('位置重叠')));

  // 东墙 max_objects=1，已有 window_east → 超上限报错
  const full = build(input => {
    input.overrides = {
      classroom: {
        add_objects: [{
          id: 'notice_3', kind: 'notice_board', slot: 'edge:east',
          edge_pos: 'left', elevation: 'mid',
        }],
      },
    };
  });
  assert.equal(full.status, 'invalid_input');
  assert.ok(full.errors.some(e => e.includes('上限')));
});

test('kind↔slot 强校验：禁止把沙发挂到边界、禁止把黑板挂到操场远景', () => {
  const wallSofa = build(input => {
    input.overrides = { classroom: { add_objects: [{ kind: 'sofa', slot: 'edge:south' }] } };
  });
  assert.equal(wallSofa.status, 'invalid_input');
  assert.ok(wallSofa.errors.some(e => e.includes('只能放在 ground')));

  const boardOnHorizon = build(input => {
    input.outline.locations.items = [{ id: 'playground', name: '操场', is_primary: true, time_of_day: '上午' }];
    input.outline.props.items = [];
    input.location_ids = ['playground'];
    input.overrides = {
      playground: {
        add_objects: [{ kind: 'blackboard', slot: 'edge:north' }],
      },
    };
  });
  assert.equal(boardOnHorizon.status, 'invalid_input');
  assert.ok(boardOnHorizon.errors.some(e => e.includes('非实墙边界')));

  const bleacherInRoom = build(input => {
    input.overrides = {
      classroom: {
        remove_objects: ['door_south'],
        add_objects: [{ kind: 'bleacher', slot: 'edge:south' }],
      },
    };
  });
  assert.equal(bleacherInRoom.status, 'invalid_input');
  assert.ok(bleacherInRoom.errors.some(e => e.includes('实墙边界')));
});

/* ========================= 五、overrides 与校验 ========================= */

test('overrides.seat_count 扩大座位数并保持标签唯一', () => {
  const out = build(input => { input.overrides = { classroom: { seat_count: 4 } }; });
  const loc = first(out);
  assert.equal(loc.seats.length, 4);
  assert.equal(findByKind(loc, 'desk').length, 4);
  const keys = loc.seats.map(s => s.position_tags.join('|'));
  assert.equal(new Set(keys).size, 4);
  assert.match(loc.evidence.seat_count_rule, /人工覆盖为 4/);
});

test('seat_count 超出上限被拒绝', () => {
  const out = build(input => { input.overrides = { classroom: { seat_count: 9 } }; });
  assert.equal(out.status, 'invalid_input');
  assert.ok(out.errors.some(e => e.includes('上限')));
  assert.deepEqual(out.locations, []);
});

test('add_objects 不允许加装饰类', () => {
  const out = build(input => {
    input.overrides = { classroom: { add_objects: [{ kind: 'wall_decor', slot: 'edge:south' }] } };
  });
  assert.equal(out.status, 'invalid_input');
  assert.ok(out.errors.some(e => e.includes('装饰')));
});

test('add_objects 地面物体必须给 position_tags，且 zone_id 必须合法', () => {
  const missingTags = build(input => {
    input.overrides = { classroom: { add_objects: [{ kind: 'desk', slot: 'ground' }] } };
  });
  assert.equal(missingTags.status, 'invalid_input');
  assert.ok(missingTags.errors.some(e => e.includes('position_tags')));

  const badZone = build(input => {
    input.overrides = {
      classroom: {
        add_objects: [{ kind: 'desk', slot: 'ground', zone_id: 'turf', position_tags: ['row3', 'center'] }],
      },
    };
  });
  assert.equal(badZone.status, 'invalid_input');
  assert.ok(badZone.errors.some(e => e.includes('zone_id')));
});

test('add_objects 合法时进入清单并标记 source=override', () => {
  const out = build(input => {
    input.overrides = {
      classroom: {
        add_objects: [{ kind: 'desk', slot: 'ground', position_tags: ['row3', 'center'] }],
      },
    };
  });
  const loc = first(out);
  const added = loc.objects.find(o => o.source === 'override');
  assert.ok(added);
  assert.equal(added.kind, 'desk');
  assert.equal(loc.seats.length, 3);
});

test('overrides 出现白名单外字段或不存在地点被拒绝', () => {
  const badKey = build(input => { input.overrides = { classroom: { color: 'red' } }; });
  assert.equal(badKey.status, 'invalid_input');
  assert.ok(badKey.errors.some(e => e.includes('不在白名单内')));

  const badLoc = build(input => { input.overrides = { gym: { seat_count: 2 } }; });
  assert.equal(badLoc.status, 'invalid_input');
  assert.ok(badLoc.errors.some(e => e.includes('不存在的地点')));
});

test('remove_objects 与 move_edge_element 校验正确', () => {
  const missing = build(input => { input.overrides = { classroom: { remove_objects: ['ghost'] } }; });
  assert.equal(missing.status, 'invalid_input');

  const blocked = build(input => {
    input.overrides = {
      classroom: { move_edge_element: { object_id: 'prop_world_map', slot: 'edge:south' } },
    };
  });
  assert.equal(blocked.status, 'invalid_input');

  const moved = build(input => {
    input.overrides = {
      classroom: {
        remove_objects: ['door_south'],
        move_edge_element: { object_id: 'prop_world_map', slot: 'edge:south' },
      },
    };
  });
  assert.equal(moved.status, 'ready');
  const map = first(moved).objects.find(o => o.kind === 'world_map');
  assert.equal(map.slot, 'edge:south');
});

test('palette 必须是本场景配色的子集', () => {
  const bad = build(input => { input.overrides = { classroom: { palette: ['金色墙面'] } }; });
  assert.equal(bad.status, 'invalid_input');

  const good = build(input => { input.overrides = { classroom: { palette: ['米白墙面', '浅蓝墙裙'] } }; });
  assert.equal(good.status, 'ready');
  assert.deepEqual(first(good).palette, ['米白墙面', '浅蓝墙裙']);
});

test('缺少 story_beats 时给出提示并丢弃全部 in_scene 道具', () => {
  const out = build(input => { delete input.outline.story_beats; });
  const loc = first(out);
  assert.ok(!loc.objects.some(o => o.kind === 'world_map'));
  assert.ok(out.warnings.some(w => w.includes('story_beats')));
  assert.equal(loc.type, 'classroom');
});

test('无角色且无道具时返回 needs_input', () => {
  const out = build(input => {
    input.outline.characters.items = [];
    input.outline.props.items = [];
    input.outline.story_beats.items = [];
  });
  assert.equal(out.status, 'needs_input');
  assert.ok(out.errors.some(e => e.includes('无法判断规模')));
});

test('location_ids 过滤与多地点调色板并集', () => {
  const single = build(input => {
    input.outline.locations.items.push({
      id: 'playground_x', name: '学校操场', is_primary: false, time_of_day: '下午',
    });
    input.location_ids = ['classroom'];
  });
  assert.equal(single.locations.length, 1);

  const multi = build(input => {
    input.outline.locations.items.push({
      id: 'living', name: '客厅', is_primary: false, time_of_day: '傍晚',
    });
    delete input.location_ids;
  });
  assert.equal(multi.locations.length, 2);
  assert.equal(multi.locations[1].type, 'living_room');
  assert.ok(multi.style.palette.length > multi.locations[0].palette.length);
});

/* ========================= 六、在场角色与座位容量 ========================= */

test('多地点未声明角色归属时，角色归入主地点，客厅不生课桌但保留自带沙发座位', () => {
  const out = build(input => {
    input.outline.locations.items.push({
      id: 'living', name: '客厅', is_primary: false, time_of_day: '傍晚',
    });
    delete input.location_ids;
  });
  assert.equal(out.status, 'ready');
  const classroom = out.locations.find(l => l.location_id === 'classroom');
  const living = out.locations.find(l => l.location_id === 'living');
  assert.equal(classroom.seats.length, 2);
  assert.ok(!living.objects.some(o => o.kind === 'desk' || o.kind === 'chair'));
  assert.ok(living.objects.some(o => o.kind === 'sofa'));
  assert.equal(living.seats.length, 3, '沙发容量 3 人，不配独立椅子');
  assert.ok(out.warnings.some(w => w.includes('主地点')));
});

test('characters[].location_id 与 overrides.cast_ids 决定各地点在场角色', () => {
  const out = build(input => {
    input.outline.locations.items = [
      { id: 'classroom', name: '明亮的英语教室', is_primary: true, time_of_day: '上午' },
      { id: 'office', name: '教师办公室', is_primary: false, time_of_day: '中午' },
    ];
    const [white, mike, zhang] = input.outline.characters.items;
    white.location_ids = ['classroom', 'office'];
    mike.location_id = 'office';
    zhang.location_id = 'classroom';
    input.outline.props.items = [];
    input.outline.story_beats.items = [];
    delete input.location_ids;
  });
  assert.equal(out.status, 'ready');
  assert.equal(out.locations.find(l => l.location_id === 'classroom').seats.length, 1);
  assert.equal(out.locations.find(l => l.location_id === 'office').seats.length, 1);

  const byOverride = build(input => {
    input.overrides = { classroom: { cast_ids: ['mike'] } };
  });
  assert.equal(first(byOverride).seats.length, 1);
  assert.ok(!first(byOverride).objects.some(o => o.kind === 'podium'));
});

test('双人桌容量与空位警告、add_objects 带容量自动补椅子', () => {
  const pair = build(input => {
    input.overrides = { classroom: { seat_count: 4, seats_per_unit: 2 } };
  });
  const loc = first(pair);
  assert.equal(findByKind(loc, 'desk').length, 2);
  assert.equal(findByKind(loc, 'chair').length, 4);
  assert.equal(loc.seats.length, 4);
  assert.deepEqual(loc.seats.map(s => s.seat_index), [1, 2, 1, 2]);

  const odd = build(input => {
    input.overrides = { classroom: { seat_count: 3, seats_per_unit: 2 } };
  });
  assert.equal(first(odd).seats.length, 4);
  assert.ok(odd.warnings.some(w => w.includes('空位')));

  const added = build(input => {
    input.overrides = {
      classroom: {
        add_objects: [{ kind: 'table', slot: 'ground', position_tags: ['row3', 'center'], capacity: 2 }],
      },
    };
  });
  const table = first(added).objects.find(o => o.source === 'override');
  assert.equal(table.capacity, 2);
  assert.equal(first(added).seats.length, 4);
});

/* ========================= 七、确定性与模板自检 ========================= */

test('输出是确定性的，且输入结构/版本校验有效', () => {
  assert.deepEqual(build(), build());

  const missing = deriveSceneLayout({ schema_version: SCHEMA_VERSION });
  assert.equal(missing.status, 'invalid_input');

  const wrongVer = build(input => { input.schema_version = '1.0'; });
  assert.equal(wrongVer.status, 'invalid_input');
  assert.ok(wrongVer.errors.some(e => e.includes('schema_version')));
});

test('几何：每个模板的物体都带有限坐标，配套椅子落在课桌背后', () => {
  for (const tpl of SCENE_TYPES) {
    const out = deriveSceneLayout({
      schema_version: SCHEMA_VERSION,
      outline: {
        meta: { title_zh: tpl.id },
        direction: { visual_style: { label: '测试画风', details: '' } },
        characters: {
          items: [1, 2].map(i => ({ id: `c${i}`, name: `C${i}`, role: '学生', appearance: '日常便装' })),
        },
        locations: { items: [{ id: 'loc', name: tpl.id, is_primary: true, time_of_day: '白天' }] },
        props: { items: [] },
        story_beats: { items: [{ visual_action: '学生在场景中活动。' }] },
      },
    });
    assert.equal(out.status, 'ready', `${tpl.id}：${out.errors.join('；')}`);
    const loc = out.locations[0];
    assert.ok(Number.isFinite(loc.space.bounds?.width_m), `${tpl.id} 缺少 space.bounds`);
    for (const obj of loc.objects) {
      assert.ok(obj.geometry
        && Number.isFinite(obj.geometry.x_m)
        && Number.isFinite(obj.geometry.z_m), `${tpl.id}.${obj.id} 缺少几何`);
    }
    for (const chair of loc.objects.filter(o => o.kind === 'chair' && o.attached_to)) {
      const parent = loc.objects.find(o => o.id === chair.attached_to);
      assert.ok(chair.geometry.z_m > parent.geometry.z_m, `${tpl.id}.${chair.id} 未落在课桌南侧（背后）`);
    }
  }
});

test('所有内置场景模板自身合法（space 完整、kind↔slot 一致、无重复定位）', () => {  for (const tpl of SCENE_TYPES) {
    assert.ok(['enclosed', 'semi_open', 'open'].includes(tpl.space.enclosure), `${tpl.id} enclosure 无效`);
    assert.ok(['room', 'hall', 'exterior'].includes(tpl.space.scale), `${tpl.id} scale 无效`);
    assert.ok(DIRECTIONS.includes(tpl.space.front_direction), `${tpl.id} front_direction 无效`);
    assert.ok(tpl.space.view_anchor.length > 0, `${tpl.id} 缺少 view_anchor`);
    assert.ok(tpl.space.ground_zones.length >= 1, `${tpl.id} 缺少 ground_zones`);

    const zoneIds = new Set(tpl.space.ground_zones.map(z => z.id));
    for (const d of DIRECTIONS) {
      assert.ok(tpl.space.boundaries[d], `${tpl.id} 缺少边界 ${d}`);
    }
    const perEdge = new Map();
    for (const obj of tpl.seedEdgeObjects) {
      const entry = KIND_CATALOG[obj.kind];
      assert.ok(entry, `${tpl.id}.${obj.id} kind 未收录`);
      assert.notEqual(entry.category, 'ground_object', `${tpl.id}.${obj.id} 地面物体不应放边界`);
      const dir = obj.slot.slice(5);
      const bKind = tpl.space.boundaries[dir].kind;
      if (entry.category === 'wall_mount') assert.equal(bKind, 'wall', `${tpl.id}.${obj.id} 贴墙物放在非墙边界`);
      if (entry.category === 'boundary_landmark') assert.notEqual(bKind, 'wall', `${tpl.id}.${obj.id} 地标放在实墙`);
      perEdge.set(obj.slot, (perEdge.get(obj.slot) || 0) + 1);
      assert.ok(perEdge.get(obj.slot) <= (tpl.space.boundaries[dir].max_objects ?? 1), `${tpl.id} ${obj.slot} 超上限`);
    }
    for (const obj of tpl.seedGroundObjects) {
      const entry = KIND_CATALOG[obj.kind];
      assert.equal(entry.category, 'ground_object', `${tpl.id}.${obj.id} 非地面物体放在 ground`);
      assert.ok(zoneIds.has(obj.zone_id), `${tpl.id}.${obj.id} zone_id 不存在`);
    }
  }
});

const exampleInput = JSON.parse(
  await readFile(new URL('./input.example.json', import.meta.url), 'utf8'),
);
const legacyManifest = JSON.parse(
  await readFile(new URL('./manifests/classroom_min.json', import.meta.url), 'utf8'),
);

test('教室：layout → manifest → enclosed 提示词完整无教室硬编码残留', () => {
  const layoutResult = deriveSceneLayout(exampleInput);
  const manifests = layoutsToManifests(layoutResult);
  assert.equal(manifests.length, 1);

  const m = manifests[0];
  assert.equal(m.space.enclosure, 'enclosed');
  assert.equal(m.schema_version, '2.0');
  assert.ok(m.architecture.north.includes('黑板'));
  assert.ok(m.architecture.west.includes('世界地图'));
  assert.ok(m.architecture.south.includes('门'));

  const prompt = buildMinimalGridPrompt(m);
  assert.match(prompt, /封闭室内空间/);
  assert.match(prompt, /物理四面墙/);
  assert.match(prompt, /明亮的英语教室/);
  assert.match(prompt, /严格 2 件「课桌」/);
  assert.match(prompt, /严格 2 件「椅子」/);
  assert.match(prompt, /严禁出现/);
});

test('操场（open）：manifest 保留跑道/草坪双分区，提示词无任何室内墙/天花板/教室词', () => {
  const layoutResult = deriveSceneLayout({
    schema_version: SCHEMA_VERSION,
    outline: {
      meta: { title_zh: '操场接力赛' },
      direction: { visual_style: { label: '清新3D动画', details: '通透日光，柔和色彩' } },
      characters: { items: [{ id: 'a', name: 'Tom', role: '学生' }, { id: 'b', name: 'Jerry', role: '学生' }] },
      locations: { items: [{ id: 'playground', name: '学校标准田径操场', is_primary: true, time_of_day: '上午晴朗' }] },
      props: { items: [] },
      story_beats: { items: [{ visual_action: 'Tom 和 Jerry 在跑道上起跑。' }] },
    },
  });
  const m = layoutsToManifests(layoutResult)[0];
  assert.equal(m.space.enclosure, 'open');
  assert.equal(m.space.ground_zones.length, 2);
  assert.ok(m.furniture.some(f => f.kind === 'goal' && f.count === 1));

  const prompt = buildMinimalGridPrompt(m);
  assert.match(prompt, /完全开放的室外场景/);
  assert.match(prompt, /物理四向边界与远景地标/);
  assert.match(prompt, /地面分区（位置固定绝不互换）/);
  assert.match(prompt, /跑道/);
  assert.match(prompt, /草坪/);
  assert.match(prompt, /天空/);
  assert.match(prompt, /严格 1 件「球门」/);
  // 光向随视角正确旋转（主光东→西：朝北=右侧光、朝西=顺光、朝东=微逆光、朝南=左侧光）
  assert.match(prompt, /左上格.*主光来自画面右侧（东侧）/);
  assert.match(prompt, /右上格.*顺光视角.*东侧/);
  assert.match(prompt, /左下格.*微逆光.*东侧/);
  assert.match(prompt, /右下格.*主光来自画面左侧（东侧）/);
  assert.ok(!prompt.includes('这是一间极简教室'));
  assert.ok(!prompt.includes('【物理四面墙'));
});

test('公园（open）：deriveMinimalManifest 统一走 2.0 链路，保留长椅且生成户外四宫格提示词', () => {
  const m = deriveMinimalManifest({
    meta: { title_zh: '长椅下的小狗 Coco' },
    direction: { visual_style: { label: '温暖3D动画', details: '柔和傍晚暖光' } },
    characters: {
      items: [
        { id: 'leo', name: 'Leo', role: '男生' },
        { id: 'ms_chen', name: 'Ms. Chen', role: '老师' },
      ],
    },
    locations: {
      items: [{ id: 'school_park_bench', name: '校园小公园林荫长椅旁', is_primary: true, time_of_day: '金色傍晚' }],
    },
    props: {
      items: [
        { id: 'wooden_bench', name: '木质长椅', appearance: '深色木质双人长椅', placement: 'in_scene', location_id: 'school_park_bench' },
        { id: 'blue_collar', name: '蓝色项圈与名牌', appearance: '蓝色尼龙项圈', placement: 'in_scene', location_id: 'school_park_bench' },
      ],
    },
    story_beats: { items: [{ visual_action: 'Leo 指向长椅下的小狗，大家观察项圈。' }] },
  });

  assert.equal(m.space.enclosure, 'open');
  assert.ok(m.furniture.some(f => f.kind === 'bench' && f.count === 1));
  const prompt = buildMinimalGridPrompt(m);
  assert.match(prompt, /校园小公园林荫长椅旁/);
  assert.match(prompt, /石板小径/);
  assert.match(prompt, /严格 1 件「长椅」/);
  assert.match(prompt, /严格 1 件「大树」/);
  assert.match(prompt, /金色傍晚/);
  assert.match(prompt, /少物体高留白与自然质感铁律/);
  assert.match(prompt, /右下格.*必须位于画面左侧/);
  assert.ok(!prompt.includes('严格 1 件「蓝色'), '小件临时道具不应画进空场');
});

test('篮球场与足球场：反打声明篮球架不出画，且保持柔和自然质感', () => {
  const bball = deriveMinimalManifest({
    meta: { title_zh: '课后投篮' },
    characters: { items: [{ id: 'a', name: 'Tom', role: '男生' }] },
    locations: { items: [{ id: 'bball', name: '校园室外篮球场', is_primary: true, time_of_day: '晴朗下午' }] },
    props: { items: [] },
    story_beats: { items: [{ visual_action: 'Tom 在三分线外投篮。' }] },
  });
  const prompt = buildMinimalGridPrompt(bball);
  assert.match(prompt, /严格 1 件「篮球架」/);
  assert.match(prompt, /少物体高留白与自然质感铁律/);
  assert.match(prompt, /右下格.*本视角不出画.*严禁在南面重复绘制/);
  assert.match(prompt, /严禁出现.*「多层教学楼」/);
});

test('半开放空间（corridor / school_gate）：生成半开放提示词骨架', () => {
  const layoutResult = deriveSceneLayout({
    schema_version: SCHEMA_VERSION,
    outline: {
      meta: { title_zh: '课间走廊' },
      direction: { visual_style: { label: '明亮卡通', details: '平涂柔和阴影' } },
      characters: { items: [{ id: 'a', name: 'Mike', role: '男生' }] },
      locations: {
        items: [
          { id: 'corridor', name: '二楼走廊', is_primary: true, time_of_day: '课间' },
          { id: 'gate', name: '学校大门口', is_primary: false, time_of_day: '放学' },
        ],
      },
      props: { items: [] },
      story_beats: { items: [] },
    },
  });
  const manifests = layoutsToManifests(layoutResult);
  assert.equal(manifests.length, 2);

  const corridorPrompt = buildMinimalGridPrompt(manifests[0]);
  assert.match(corridorPrompt, /半开放空间/);
  assert.match(corridorPrompt, /顶部与天空/);
  assert.match(corridorPrompt, /走廊大窗/);

  const gatePrompt = buildMinimalGridPrompt(manifests[1]);
  assert.match(gatePrompt, /半开放空间/);
  assert.match(gatePrompt, /校门/);
});

test('向后兼容：旧版无 space 字段的 classroom_min.json 仍能正常生成室内提示词', () => {
  assert.equal(legacyManifest.space, undefined);
  const prompt = buildMinimalGridPrompt(legacyManifest);
  assert.match(prompt, /极简教室/);
  assert.match(prompt, /封闭室内空间/);
  assert.match(prompt, /物理四面墙/);
  assert.match(prompt, /黑板/);
});

test('needs_input / invalid_input 的 layoutResult 默认被 layoutsToManifests 拦住', () => {
  const need = deriveSceneLayout({
    schema_version: SCHEMA_VERSION,
    outline: {
      meta: { title_zh: '海滩' },
      characters: { items: [{ id: 'a', name: 'A', role: '男生' }] },
      locations: { items: [{ id: 'beach', name: '阳光海滩', is_primary: true }] },
      props: { items: [] },
      story_beats: { items: [] },
    },
  });
  assert.equal(need.status, 'needs_input');
  assert.throws(() => layoutsToManifests(need), /needs_input/);
  // 显式 allowNeedsInput 时允许预览转换
  assert.equal(layoutsToManifests(need, { allowNeedsInput: true }).length, 1);

  assert.throws(() => layoutToManifest({ location_id: 'bad' }), /缺少 Schema 2.0/);
});

/* ------------------------- 四机位逐件几何 ------------------------- */

const twoStudents = {
  items: [
    { id: 'alex', name: 'Alex', role: '学生', appearance: '便装' },
    { id: 'jamie', name: 'Jamie', role: '学生', appearance: '便装' },
  ],
};

function outlineFor(id, name, visual_detail) {
  return {
    meta: { title_zh: `${name}测试` },
    direction: { visual_style: { label: '温暖3D动画', details: '自然日光' } },
    characters: twoStudents,
    locations: { items: [{ id, name, visual_detail, is_primary: true, time_of_day: '晴朗上午' }] },
    props: { items: [] },
    story_beats: { items: [{ visual_action: '两名学生在场景内活动。' }] },
  };
}

function cellMap(cell) {
  return Object.fromEntries(cell.visible.map(item => [item.id, item]));
}

test('教室：每件物体在四格各计一次，正反拍左右镜像且朝向正确', () => {
  const manifest = layoutsToManifests(deriveSceneLayout(exampleInput))[0];
  const analysis = analyzeManifest(manifest);
  assert.ok(analysis, '应能算出四机位判定');
  assert.deepEqual(analysis.cells.map(cell => cell.view), ['front', 'left', 'right', 'back']);

  const counts = new Map();
  for (const cell of analysis.cells) {
    for (const item of [...cell.visible, ...cell.out]) counts.set(item.id, (counts.get(item.id) || 0) + 1);
  }
  const ids = manifest.furniture.flatMap(f => f.items.map(item => item.id));
  for (const id of ids) assert.equal(counts.get(id), 4, `${id} 未在四格各计一次`);

  const front = cellMap(analysis.cells[0]);
  const back = cellMap(analysis.cells[3]);
  assert.equal(front.desk_1.side, 'left');
  assert.equal(front.desk_1.facing, 'away');
  assert.equal(back.desk_1.side, 'right');
  assert.equal(back.desk_1.facing, 'toward');
  assert.equal(back.desk_2.side, 'left');
  assert.equal(back.desk_2.facing, 'toward');

  const prompt = buildMinimalGridPrompt(manifest);
  const backLine = prompt.split('\n').find(line => line.startsWith('- 右下格'));
  assert.match(backLine, /1件「课桌」（画面右侧（与左上格相反，必须位于画面右侧）[^；]*正面朝向镜头/);
  assert.match(backLine, /1件「课桌」（画面左侧/);
  assert.doesNotMatch(backLine, /画面右侧（与左上格相反，必须位于画面右侧）[^；]*；1件「课桌」（画面右侧/);
});

test('办公室：贴东墙柜子在右侧机位出画，反拍落在左缘且侧面可见', () => {
  const manifest = deriveMinimalManifest(outlineFor('company_office', '公司办公室', '干净的办公桌、文件柜和窗户。'));
  const analysis = analyzeManifest(manifest);
  const leftCell = analysis.cells.find(cell => cell.view === 'left');
  const cabinetOut = leftCell.out.find(item => item.kind === 'cabinet');
  assert.equal(cabinetOut.reason, 'behind', '贴东墙的柜子在东侧机位应位于镜头身后');

  const back = cellMap(analysis.cells[3]);
  assert.equal(back.cabinet_east.side, 'left');
  assert.equal(back.cabinet_east.facing, 'side');
  assert.equal(back.desk_1.side, 'right');
  assert.equal(back.desk_2.side, 'left');

  const prompt = buildMinimalGridPrompt(manifest);
  const leftLine = prompt.split('\n').find(line => line.startsWith('- 右上格'));
  assert.match(leftLine, /本视角不出画，严禁在.*重复绘制/);
});

test('户外：篮球架远端与球门左右分区都由几何算出', () => {
  const hoop = deriveMinimalManifest(outlineFor('bball', '校园室外篮球场', '红褐色球场与北端篮球架。'));
  const hoopAnalysis = analyzeManifest(hoop);
  const hoopBack = hoopAnalysis.cells.find(cell => cell.view === 'back');
  assert.equal(hoopBack.out.find(item => item.kind === 'basketball_hoop').reason, 'behind');
  const hoopFront = cellMap(hoopAnalysis.cells[0]);
  assert.equal(hoopFront.hoop_1.facing, 'toward');

  const goal = deriveMinimalManifest(outlineFor('playground', '学校标准田径操场', '红色跑道毗邻草坪，远端有球门。'));
  const goalAnalysis = analyzeManifest(goal);
  const front = cellMap(goalAnalysis.cells[0]);
  const back = cellMap(goalAnalysis.cells[3]);
  assert.ok(front.goal_1, '球门在正面机位应可见');
  assert.equal(front.goal_1.side, 'right');
  assert.equal(back.goal_1.side, 'left');
  assert.equal(front.goal_1.facing, 'toward');
  assert.equal(back.goal_1.facing, 'away');
});
