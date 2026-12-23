//! Manual WebGPU frame stepping for the same canvas, camera and scene as the JS engines.
use bevy::{
    app::PluginsState,
    core_pipeline::tonemapping::Tonemapping,
    prelude::*,
    render::RenderPlugin,
    window::{
        PrimaryWindow, RawHandleWrapper, RawHandleWrapperHolder, WindowPlugin, WindowResolution,
        WindowWrapper,
    },
    winit::WinitPlugin,
};
use raw_window_handle::{
    DisplayHandle, HandleError, HasDisplayHandle, HasWindowHandle, WebWindowHandle, WindowHandle,
};
use wasm_bindgen::prelude::*;

mod scenes;

// wgpu resolves WebWindowHandle through the data-raw-handle attribute on the
// page's one HTMLCanvasElement. No winit RAF loop may race the test clock.
struct Canvas;

impl HasWindowHandle for Canvas {
    fn window_handle(&self) -> Result<WindowHandle<'_>, HandleError> {
        // SAFETY: the hosting page reserves numeric ID 1 for its canvas and
        // retains it until the Rust app and its surface have been dropped.
        Ok(unsafe { WindowHandle::borrow_raw(WebWindowHandle::new(1).into()) })
    }
}

impl HasDisplayHandle for Canvas {
    fn display_handle(&self) -> Result<DisplayHandle<'_>, HandleError> {
        Ok(DisplayHandle::web())
    }
}

fn attach_canvas(app: &mut App) {
    let handle = RawHandleWrapper::new(&WindowWrapper::new(Canvas)).expect("web canvas");
    let world = app.world_mut();
    let (entity, holder) = world
        .query_filtered::<(Entity, &RawHandleWrapperHolder), With<PrimaryWindow>>()
        .single(world)
        .expect("one benchmark window");
    *holder.0.lock().unwrap() = Some(handle.clone());
    world.entity_mut(entity).insert(handle);
}

#[derive(Resource)]
struct Fixture {
    kind: String,
    positions: Vec<f32>,
    colors: Vec<u32>,
    sizes: Vec<f32>,
    lights: Vec<f32>,
}

#[derive(Resource, Default)]
struct Frame(u32);

const PARTS_PER_AGENT: usize = 6;

#[derive(Resource, Default)]
struct AgentTransforms(Vec<f32>);

#[derive(Component)]
struct Moving(usize);

fn setup(
    mut commands: Commands,
    bench: Res<Fixture>,
    mut meshes: ResMut<Assets<Mesh>>,
    mut materials: ResMut<Assets<StandardMaterial>>,
) {
    commands.spawn((
        Camera3d::default(),
        Projection::Perspective(PerspectiveProjection {
            fov: 50f32.to_radians(),
            near: 0.1,
            far: 200.,
            ..default()
        }),
        Transform::from_xyz(0., 0., 18.),
        Tonemapping::None,
        Msaa::Off,
    ));
    let lit = matches!(bench.kind.as_str(), "pbr" | "lights" | "shadow");
    if lit {
        commands.insert_resource(GlobalAmbientLight {
            color: Color::WHITE,
            brightness: 0.3,
            ..default()
        });
        commands.spawn((
            DirectionalLight {
                illuminance: 1.2,
                ..default()
            },
            Transform::from_xyz(3., 5., 4.).looking_at(Vec3::ZERO, Vec3::Y),
        ));
        for xyz in bench.lights.chunks_exact(3) {
            commands.spawn((
                PointLight {
                    intensity: 2.,
                    range: 6.,
                    ..default()
                },
                Transform::from_xyz(xyz[0], xyz[1], xyz[2]),
            ));
        }
    }
    // The page adds these objects itself, through the calls in scenes.rs.
    if matches!(bench.kind.as_str(), "skinned" | "post" | "stream") {
        return;
    }
    let unit = meshes.add(Cuboid::new(1., 1., 1.));
    let mut palette = std::collections::HashMap::new();
    for (i, xyz) in bench.positions.chunks_exact(3).enumerate() {
        let rgb = bench.colors[i];
        let material = palette.entry(rgb).or_insert_with(|| {
            let color = Color::srgb_u8((rgb >> 16) as u8, (rgb >> 8) as u8, rgb as u8);
            materials.add(StandardMaterial {
                base_color: color,
                unlit: !lit,
                perceptual_roughness: 0.55,
                metallic: 0.1,
                ..default()
            })
        });
        if bench.kind == "agents" {
            for part in 0..PARTS_PER_AGENT {
                commands.spawn((
                    Mesh3d(unit.clone()),
                    MeshMaterial3d(material.clone()),
                    Transform::default(),
                    Moving(i * PARTS_PER_AGENT + part),
                ));
            }
            continue;
        }
        let mesh = if bench.kind == "unique" {
            meshes.add(Cuboid::new(1., 1., 1.))
        } else {
            unit.clone()
        };
        let mut entity = commands.spawn((
            Mesh3d(mesh),
            MeshMaterial3d(material.clone()),
            Transform::from_xyz(xyz[0], xyz[1], xyz[2]).with_scale(Vec3::splat(bench.sizes[i])),
        ));
        if bench.kind == "animated" {
            entity.insert(Moving(i));
        }
    }
}

fn move_scene(
    frame: Res<Frame>,
    scene: Res<Fixture>,
    pose: Res<AgentTransforms>,
    mut moving: Query<(&Moving, &mut Transform), Without<Camera3d>>,
    mut camera: Query<&mut Transform, With<Camera3d>>,
) {
    let i = frame.0 as f64;
    if scene.kind == "camera" {
        for mut t in &mut camera {
            t.translation.x = ((i / 60.).sin() * 3.) as f32;
        }
    }
    if scene.kind == "agents" {
        if pose.0.is_empty() {
            return;
        }
        for (Moving(k), mut t) in &mut moving {
            *t = Transform::from_matrix(Mat4::from_cols_slice(&pose.0[k * 16..]));
        }
        return;
    }
    for (Moving(k), mut t) in &mut moving {
        t.translation.y =
            scene.positions[k * 3 + 1] + (0.1 * (i / 30. + *k as f64 * 0.31).sin()) as f32;
    }
}

#[wasm_bindgen]
pub struct Benchmark {
    app: App,
    ready: bool,
}

#[wasm_bindgen]
impl Benchmark {
    #[wasm_bindgen(constructor)]
    pub fn new(
        width: u32,
        height: u32,
        kind: String,
        positions: Vec<f32>,
        colors: Vec<u32>,
        sizes: Vec<f32>,
        lights: Vec<f32>,
    ) -> Result<Benchmark, JsValue> {
        if positions.len() != sizes.len() * 3
            || colors.len() != sizes.len()
            || lights.len() % 3 != 0
        {
            return Err(JsValue::from_str("invalid benchmark arrays"));
        }
        let mut app = App::new();
        let window = Window {
            resolution: WindowResolution::new(width, height).with_scale_factor_override(1.),
            canvas: Some("#bench".into()),
            fit_canvas_to_parent: false,
            ..default()
        };
        app.insert_resource(Fixture {
            kind,
            positions,
            colors,
            sizes,
            lights,
        })
        .init_resource::<Frame>()
        .init_resource::<AgentTransforms>()
        .insert_resource(ClearColor(Color::srgb_u8(16, 24, 32)))
        .add_plugins(
            DefaultPlugins
                .set(WindowPlugin {
                    primary_window: Some(window),
                    ..default()
                })
                .add_after::<WindowPlugin>(attach_canvas)
                .set(RenderPlugin {
                    synchronous_pipeline_compilation: true,
                    ..default()
                })
                .disable::<WinitPlugin>(),
        )
        .add_systems(Startup, setup)
        .add_systems(Update, move_scene);
        Ok(Benchmark { app, ready: false })
    }

    pub fn ready(&mut self) -> bool {
        if !self.ready && self.app.plugins_state() == PluginsState::Ready {
            self.app.finish();
            self.app.cleanup();
            self.ready = true;
        }
        self.ready
    }

    pub fn frame_agents(&mut self, index: u32, matrices: &[f32]) -> Result<(), JsValue> {
        let scene = self.app.world().resource::<Fixture>();
        if scene.kind != "agents" || matrices.len() != scene.sizes.len() * PARTS_PER_AGENT * 16 {
            return Err(JsValue::from_str("invalid agent transforms"));
        }
        let mut pose = self.app.world_mut().resource_mut::<AgentTransforms>();
        pose.0.clear();
        pose.0.extend_from_slice(matrices);
        self.frame(index);
        Ok(())
    }

    pub fn frame(&mut self, index: u32) {
        self.app.world_mut().resource_mut::<Frame>().0 = index;
        self.app.update();
    }
}
