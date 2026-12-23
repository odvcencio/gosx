//! Skinned, post-effect and streamed scenes. The page passes the same arrays
//! that the JS engines use. Bevy has no splat renderer, and its ambient
//! occlusion does not run on WebGPU in a browser.
use crate::{Benchmark, Fixture};
use bevy::{
    asset::RenderAssetUsages,
    camera::Hdr,
    core_pipeline::tonemapping::Tonemapping,
    mesh::{
        Indices, PrimitiveTopology, VertexAttributeValues,
        skinning::{SkinnedMesh, SkinnedMeshInverseBindposes},
    },
    post_process::bloom::{Bloom, BloomCompositeMode, BloomPrefilter},
    prelude::*,
    render::view::ColorGrading,
};
use std::collections::HashMap;
use wasm_bindgen::prelude::*;

/// Joint entities, figure by figure, in the order of the rotation array.
#[derive(Resource)]
struct Bones(Vec<Entity>);

#[derive(Resource, Default)]
struct Tiles {
    indices: Vec<u32>,
    palette: HashMap<u32, Handle<StandardMaterial>>,
    live: HashMap<String, Entity>,
}

fn unlit(rgb: u32, boost: f32) -> StandardMaterial {
    let color = Color::srgb_u8((rgb >> 16) as u8, (rgb >> 8) as u8, rgb as u8).to_linear();
    StandardMaterial {
        base_color: LinearRgba::rgb(color.red * boost, color.green * boost, color.blue * boost)
            .into(),
        unlit: true,
        ..default()
    }
}

fn triples(values: &[f32]) -> Vec<[f32; 3]> {
    values.as_chunks::<3>().0.to_vec()
}

fn mesh(positions: &[f32], normals: &[f32], indices: &[u32]) -> Mesh {
    Mesh::new(
        PrimitiveTopology::TriangleList,
        RenderAssetUsages::RENDER_WORLD,
    )
    .with_inserted_attribute(Mesh::ATTRIBUTE_POSITION, triples(positions))
    .with_inserted_attribute(Mesh::ATTRIBUTE_NORMAL, triples(normals))
    .with_inserted_indices(Indices::U32(indices.to_vec()))
}

fn camera(world: &mut World) -> Entity {
    world
        .query_filtered::<Entity, With<Camera3d>>()
        .single(world)
        .expect("one benchmark camera")
}

#[wasm_bindgen]
impl Benchmark {
    /// Adds one skinned figure per fixture position. Call after `ready`.
    #[allow(clippy::too_many_arguments)]
    pub fn add_rigs(
        &mut self,
        positions: &[f32],
        normals: &[f32],
        joints: &[u16],
        weights: &[f32],
        indices: &[u32],
        inverse_binds: &[f32],
        parents: &[i32],
        offsets: &[f32],
        rotation: &[f32],
    ) {
        let world = self.app.world_mut();
        let figure = mesh(positions, normals, indices)
            .with_inserted_attribute(
                Mesh::ATTRIBUTE_JOINT_INDEX,
                VertexAttributeValues::Uint16x4(joints.as_chunks::<4>().0.to_vec()),
            )
            .with_inserted_attribute(
                Mesh::ATTRIBUTE_JOINT_WEIGHT,
                weights.as_chunks::<4>().0.to_vec(),
            );
        let figure = world.resource_mut::<Assets<Mesh>>().add(figure);
        let inverse_bindposes = world
            .resource_mut::<Assets<SkinnedMeshInverseBindposes>>()
            .add(
                inverse_binds
                    .chunks_exact(16)
                    .map(Mat4::from_cols_slice)
                    .collect::<Vec<_>>(),
            );
        let (places, colors, sizes) = {
            let scene = world.resource::<Fixture>();
            (
                scene.positions.clone(),
                scene.colors.clone(),
                scene.sizes.clone(),
            )
        };
        let mut palette = HashMap::new();
        let mut bones = Vec::with_capacity(sizes.len() * parents.len());
        for (i, size) in sizes.iter().enumerate() {
            let material = palette
                .entry(colors[i])
                .or_insert_with(|| {
                    world
                        .resource_mut::<Assets<StandardMaterial>>()
                        .add(unlit(colors[i], 1.))
                })
                .clone();
            let root = world
                .spawn((
                    Mesh3d(figure.clone()),
                    MeshMaterial3d(material),
                    Transform {
                        translation: Vec3::from_slice(&places[i * 3..]),
                        rotation: Quat::from_slice(rotation),
                        scale: Vec3::splat(*size),
                    },
                ))
                .id();
            let mut own: Vec<Entity> = Vec::with_capacity(parents.len());
            for (j, parent) in parents.iter().enumerate() {
                let parent = usize::try_from(*parent).map_or(root, |p| own[p]);
                let offset = Transform::from_translation(Vec3::from_slice(&offsets[j * 3..]));
                own.push(world.spawn((offset, ChildOf(parent))).id());
            }
            world.entity_mut(root).insert(SkinnedMesh {
                inverse_bindposes: inverse_bindposes.clone(),
                joints: own.clone(),
            });
            bones.extend(own);
        }
        world.insert_resource(Bones(bones));
    }

    /// Draws a frame after setting the local rotation of every joint.
    pub fn frame_rigs(&mut self, index: u32, rotations: &[f32]) -> Result<(), JsValue> {
        self.app
            .world_mut()
            .resource_scope(|world, bones: Mut<Bones>| {
                if rotations.len() != bones.0.len() * 4 {
                    return Err(JsValue::from_str("invalid joint rotations"));
                }
                let mut transforms = world.query::<&mut Transform>();
                for (bone, rotation) in bones.0.iter().zip(rotations.chunks_exact(4)) {
                    if let Ok(mut transform) = transforms.get_mut(world, *bone) {
                        transform.rotation = Quat::from_slice(rotation);
                    }
                }
                Ok(())
            })?;
        self.frame(index);
        Ok(())
    }

    /// Adds one box with a colour that may be brighter than the screen.
    pub fn add_box(&mut self, rgb: u32, boost: f32, position: &[f32], scale: &[f32]) {
        let world = self.app.world_mut();
        let cube = world
            .get_resource_or_init::<PostCube>()
            .0
            .clone()
            .unwrap_or_else(|| {
                let cube = world
                    .resource_mut::<Assets<Mesh>>()
                    .add(Cuboid::new(1., 1., 1.));
                world.resource_mut::<PostCube>().0 = Some(cube.clone());
                cube
            });
        let material = world
            .resource_mut::<Assets<StandardMaterial>>()
            .add(unlit(rgb, boost));
        world.spawn((
            Mesh3d(cube),
            MeshMaterial3d(material),
            Transform::from_translation(Vec3::from_slice(position))
                .with_scale(Vec3::from_slice(scale)),
        ));
    }

    /// Turns bloom and the tone curve on or off. `strength` is Bevy's own
    /// intensity and `exposure` is in stops.
    pub fn set_effects(
        &mut self,
        bloom: bool,
        tonemap: bool,
        threshold: f32,
        strength: f32,
        exposure: f32,
    ) {
        let world = self.app.world_mut();
        let target = camera(world);
        let mut camera = world.entity_mut(target);
        let mut grading = ColorGrading::default();
        grading.global.exposure = if tonemap { exposure } else { 0. };
        camera.insert((
            Hdr,
            grading,
            if tonemap {
                Tonemapping::AcesFitted
            } else {
                Tonemapping::None
            },
        ));
        if bloom {
            camera.insert(Bloom {
                intensity: strength,
                prefilter: BloomPrefilter {
                    threshold,
                    threshold_softness: 0.,
                },
                composite_mode: BloomCompositeMode::Additive,
                ..Bloom::NATURAL
            });
        } else {
            camera.remove::<Bloom>();
        }
    }

    /// Sets the triangle list that every tile uses.
    pub fn begin_world(&mut self, indices: Vec<u32>) {
        self.app.insert_resource(Tiles {
            indices,
            ..default()
        });
    }

    pub fn add_tile(
        &mut self,
        key: String,
        x: f32,
        z: f32,
        rgb: u32,
        positions: &[f32],
        normals: &[f32],
    ) {
        self.app
            .world_mut()
            .resource_scope(|world, mut tiles: Mut<Tiles>| {
                let ground = mesh(positions, normals, &tiles.indices);
                let ground = world.resource_mut::<Assets<Mesh>>().add(ground);
                let material = tiles
                    .palette
                    .entry(rgb)
                    .or_insert_with(|| {
                        world
                            .resource_mut::<Assets<StandardMaterial>>()
                            .add(unlit(rgb, 1.))
                    })
                    .clone();
                let tile = world
                    .spawn((
                        Mesh3d(ground),
                        MeshMaterial3d(material),
                        Transform::from_xyz(x, 0., z),
                    ))
                    .id();
                tiles.live.insert(key, tile);
            });
    }

    /// Dropping the entity drops the last handle to its mesh.
    pub fn remove_tile(&mut self, key: &str) {
        let world = self.app.world_mut();
        if let Some(tile) = world.resource_mut::<Tiles>().live.remove(key) {
            world.despawn(tile);
        }
    }

    /// Draws a frame from a camera that looks along -Z with a pitch.
    pub fn frame_from(&mut self, index: u32, x: f32, y: f32, z: f32, pitch: f32) {
        let world = self.app.world_mut();
        let target = camera(world);
        world
            .entity_mut(target)
            .insert(Transform::from_xyz(x, y, z).with_rotation(Quat::from_rotation_x(pitch)));
        self.frame(index);
    }
}

#[derive(Resource, Default)]
struct PostCube(Option<Handle<Mesh>>);
