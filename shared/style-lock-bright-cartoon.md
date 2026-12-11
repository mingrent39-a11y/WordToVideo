# 风格锁定 · 明亮卡通动画

用于把 Oliver 系列首帧/机位图的画风固化成一段可直接复用的 prompt。来源：`storyboard_workflow_v1/workflow-run-20261202-152507-25892/outline-e2c75d38` 的 `visual_style` 字段，以及该 run 中 16 镜机位底图与首帧的实测表现（模型 gpt-image-2，输出 1672×941 / 16:9）。

用法：把下面的【风格段】整段前置或追加到任意「人物 + 场景」描述之后即可，**不要改写风格段本身的措辞**。管线中使用时，直接把这个文件的内容作为 `visual_style.details` 传入 `art_asset_node_v1` / `camera_setup_node_v1` / `keyframe_node_v1`。

---

## 中文版（主用）

```
【画面风格】明亮卡通动画（2D 平色赛璐璐插画，少儿英语教材 / 欧美 TV-Y 动画质感）。
线条：干净、圆润、粗细均匀的闭合描边，墨色为暖深棕灰而非纯黑，转角圆角处理；
无粗细渐变、无速写抖线、无交叉排线。
上色：色块平涂为主，每个形体只叠一层柔和渐层阴影与一层更深的闭塞阴影
（物体与地面、物体与物体的接触处），边缘干净不出界；
不使用噪点、颗粒、纸张纹理、水渍或厚涂笔触。
配色：高饱和的明亮中间调，主色为暖阳黄（墙面与木家具）、天蓝（窗与窗帘）、
校服红（点缀），辅以米白、浅木色、柔和薄荷绿；
避免纯黑重阴影、避免暗调低饱和、避免荧光色。
人物：头身比约 5–6 头身，儿童绘本比例；脸部为 anime-lite——眼睛偏大、
黑眼珠带 1–2 点高光，鼻子以简短线条或小圆表示，嘴型简单，眉毛写实可辨；
表情与手势适度夸张（惊讶时眼睛放大、兴奋时身体前倾），动作带轻微弹性与蓄力回弹；
肤色健康暖调带淡红晕；服装为平涂加一处褶皱阴影，
材质通过颜色与轮廓区分而非写实纹理；同一个人物跨图不得改变脸型、发型与整套服装。
光影：单一主光为白天自然光，从窗的方位斜射入内，在地面与墙面形成 2–3 道柔和矩形光带；
整体高调明亮，阴影浅而偏暖（暖灰紫而非黑），物体下方有柔和接触阴影；
无强轮廓光、无戏剧性明暗对比、无镜头光晕。
构图：16:9 横构图，视平线接近站立人眼或坐姿眼高，
主体按画面中轴或三分法稳定摆放，背景保留干净留白，
环境物件 2–4 件核心锚点即可，不堆砌杂物。
禁止：照片写实、3D 渲染与 CGI 质感、厚涂油画笔触、水彩晕染、
暗黑恐怖或低饱和冷调、粗黑描边、粗细不一的手绘线、
复杂背景纹理、成人化或过度 Q 版的人物比例、画面中的乱码文字。
```

## 英文版（模型对英文风格词更敏感时使用）

```
Art style: bright cartoon animation, 2D flat cel-shaded illustration for children's
educational materials, in the manner of Western preschool TV animation.
Line: clean, rounded, closed outlines of even weight in warm dark brown-grey (not pure black),
rounded corners, no tapering, no sketchy strokes, no cross-hatching.
Color: flat color blocks, each form carrying exactly one soft gradient shadow and one deeper
occlusion shadow where it meets the ground or another object; crisp edges, no grain, no noise,
no paper texture, no impasto brushwork.
Palette: vivid but soft mid-tones led by sunny yellow (walls, wooden furniture), sky blue
(windows, curtains) and school-uniform red accents, with cream, light wood and soft mint green;
no pure-black shadows, no dark desaturated mood, no neon.
Characters: 5–6 head-tall storybook proportions; anime-lite faces with large eyes carrying
one or two highlights, a small nose, a simple mouth and readable brows; expressions and
gestures mildly exaggerated (eyes widen in surprise, body leans forward in excitement) with
slight squash-and-stretch; warm healthy skin with soft blush; clothing in flat color with a
single fold shadow, material conveyed by color and silhouette rather than texture; the same
character keeps an identical face, hairstyle and outfit in every image.
Light: one daylight key from the window side raking across the room, casting two or three soft
rectangular light bands on floor and wall; high-key, shallow warm shadows (warm grey-violet,
never black), soft contact shadows under objects; no rim light, no dramatic chiaroscuro, no lens flare.
Composition: 16:9 landscape, eye level at standing or seated height, subject placed stably
on the center axis or thirds, clean background with generous negative space and only two to
four anchor props, uncluttered.
Negative: photorealism, 3D render or CGI, oil-paint impasto, watercolor wash, dark or horror
mood, low-saturation cold grading, heavy black outlines, uneven hand-drawn line weight,
busy background texture, adult or overly chibi proportions, garbled text in frame.
```

## 负向提示词（支持独立 negative 字段的模型）

```
photorealistic, 3D render, CGI, octane, blender, oil painting, impasto, watercolor,
sketch, cross-hatching, thick black outline, uneven line weight, grain, noise, film grain,
paper texture, dark moody lighting, horror, low saturation, cold color grading,
dramatic chiaroscuro, rim light, lens flare, bokeh, depth of field blur,
cluttered background, adult proportions, chibi, deformed hands, garbled text, watermark
```

## 出同场景一组图时的附加锁

当年 16 镜最大的问题是「同一间教室被重画 16 次」。要出一组同场景图，在风格段之后必须再加一段场景锚点锁，且这段在一组图里**逐字不变**（只改机位与人物）：

```
【场景锚点锁】同一场景的所有图共用以下固定设定，不得增删或替换：
墙面为米白，木家具为暖木色；窗在<方位>，窗帘为<颜色>，窗框<材质与颜色>；
<锚点物件1：位置+材质+颜色>；<锚点物件2：位置+材质+颜色>；<锚点物件3>；
黑板/墙面内容保持<具体内容或"空白">；地面为<材质+颜色>，<光带数量与走向>。
机位、景别、人物姿态可以变，以上固定陈设的颜色、位置、材质与数量一律不变。
```

## 参数建议

16:9 横构图（1672×941 或 1536×864）；风格一致性优先时用参考图（一张已定稿首帧）做 image reference，文字仅作补充；单张出图比一次多图更稳。
