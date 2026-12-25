package schema

import "testing"

func TestValidateTerrainTilesLevelsAndFoliage(t *testing.T) {
	valid := []byte(`{
		"schema": "gosx.scene3d.ir.v1",
		"environment": {
			"terrain": {
				"id": "world",
				"tiles": [
					{"id": "t0", "columns": 3, "rows": 3, "levels": 1, "minX": 0, "minZ": 0, "sizeX": 64, "sizeZ": 64, "baseY": 0, "heightScale": 10, "minHeight": 0, "maxHeight": 10, "spacing": 2}
				]
			}
		}
	}`)
	if r := ValidateJSON(valid, Options{Strict: true}); !r.Valid {
		t.Fatalf("expected valid tiled terrain, got: %+v", r.Diagnostics)
	}

	zeroLevels := []byte(`{
		"schema": "gosx.scene3d.ir.v1",
		"environment": {
			"terrain": {
				"id": "world",
				"tiles": [
					{"id": "t0", "columns": 3, "rows": 3, "levels": 0, "minX": 0, "minZ": 0, "sizeX": 64, "sizeZ": 64, "baseY": 0, "heightScale": 10, "minHeight": 0, "maxHeight": 10, "spacing": 2}
				]
			}
		}
	}`)
	if r := ValidateJSON(zeroLevels, Options{Strict: true}); r.Valid || !hasDiagCode(r, "scene.environment.invalid_terrain") {
		t.Fatalf("expected tile levels=0 to fail with scene.environment.invalid_terrain, got: %+v", r.Diagnostics)
	}

	withFoliage := []byte(`{
		"schema": "gosx.scene3d.ir.v1",
		"environment": {
			"foliage": {"enabled": true},
			"terrain": {
				"id": "world",
				"tiles": [
					{"id": "t0", "columns": 3, "rows": 3, "levels": 1, "minX": 0, "minZ": 0, "sizeX": 64, "sizeZ": 64, "baseY": 0, "heightScale": 10, "minHeight": 0, "maxHeight": 10, "spacing": 2}
				]
			}
		}
	}`)
	if r := ValidateJSON(withFoliage, Options{Strict: true}); r.Valid || !hasDiagCode(r, "scene.environment.invalid_terrain") {
		t.Fatalf("expected foliage + tiled terrain to fail with scene.environment.invalid_terrain, got: %+v", r.Diagnostics)
	}

	dupDefaultID := []byte(`{
		"schema": "gosx.scene3d.ir.v1",
		"environment": {
			"terrain": {
				"id": "world",
				"tiles": [
					{"id": "tile-1", "columns": 3, "rows": 3, "levels": 1, "minX": 0, "minZ": 0, "sizeX": 64, "sizeZ": 64, "baseY": 0, "heightScale": 10, "minHeight": 0, "maxHeight": 10, "spacing": 2},
					{"id": "", "columns": 3, "rows": 3, "levels": 1, "minX": 64, "minZ": 0, "sizeX": 64, "sizeZ": 64, "baseY": 0, "heightScale": 10, "minHeight": 0, "maxHeight": 10, "spacing": 2}
				]
			}
		}
	}`)
	if r := ValidateJSON(dupDefaultID, Options{Strict: true}); r.Valid || !hasDiagCode(r, "scene.environment.invalid_terrain") {
		t.Fatalf("expected explicit tile-1 colliding with defaulted blank id to fail with scene.environment.invalid_terrain, got: %+v", r.Diagnostics)
	}
}
