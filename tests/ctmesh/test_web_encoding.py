"""DW-2 (ANN-83) web model encoding: 14-bit positions and meshopt OCTAHEDRAL normals (gltf-transform "high")."""
import numpy as np
import trimesh

from emgmirror.ctmesh import gltf


def test_octahedral_filter_matches_the_meshopt_decoder():
    import meshoptimizer as mo

    rng = np.random.default_rng(0)
    N = rng.normal(size=(20000, 3))
    N /= np.linalg.norm(N, axis=1, keepdims=True)
    enc = gltf.encode_filter_oct(N)
    lib = np.asarray(mo.decode_filter_oct(enc.copy(), len(N), 4)).reshape(-1, 4)[:, :3].astype(float)
    lib /= np.linalg.norm(lib, axis=1, keepdims=True)
    angle = np.degrees(np.arccos(np.clip((lib * N).sum(1), -1, 1)))
    assert angle.max() < 1.5  # 8-bit octahedral: about 1 degree at worst, invisible in shading
    ours = np.frombuffer(gltf._decode_oct(enc.tobytes(), len(N), 4), np.int8).reshape(-1, 4)
    assert np.abs(ours[:, :3].astype(int) - np.asarray(mo.decode_filter_oct(enc.copy(), len(N), 4)).reshape(-1, 4)[:, :3]).max() <= 1


def test_web_glb_uses_filters_and_stays_accurate(tmp_path):
    m = trimesh.creation.icosphere(5, 120.0)  # a 24 cm structure: the quantisation step is 15 micrometres
    p = gltf.write_glb(tmp_path / "w.glb", [gltf.GltfNode("s", m)], compress=True)
    doc, nodes = gltf.read_glb(p)
    filters = {v["extensions"]["EXT_meshopt_compression"].get("filter") for v in doc["bufferViews"]}
    assert "OCTAHEDRAL" in filters
    pos = doc["accessors"][doc["meshes"][0]["primitives"][0]["attributes"]["POSITION"]]
    assert max(pos["max"]) <= (1 << gltf.POSITION_BITS) - 1
    P = nodes[0]["positions_gltf"] * 1000  # mm
    r = np.linalg.norm(P - P.mean(0), axis=1)
    assert np.allclose(r, 120.0, atol=0.15)  # sub-voxel
    n = nodes[0]["normals"]
    radial = (P - P.mean(0)) / r[:, None]
    assert np.degrees(np.arccos(np.clip((n / np.linalg.norm(n, axis=1, keepdims=True) * radial).sum(1), -1, 1))).max() < 3


def test_web_glb_is_smaller_than_the_16_bit_plain_encoding(tmp_path, monkeypatch):
    m = trimesh.creation.icosphere(6, 80.0)
    new = gltf.write_glb(tmp_path / "new.glb", [gltf.GltfNode("s", m)], compress=True).stat().st_size
    monkeypatch.setattr(gltf, "POSITION_BITS", 16)
    monkeypatch.setattr(gltf, "encode_filter_oct", lambda N, bits=8: _plain_int8(N))
    old = gltf.write_glb(tmp_path / "old.glb", [gltf.GltfNode("s", m)], compress=True).stat().st_size
    assert new < 0.9 * old  # an icosphere; real anatomy gains more (whole body: see latency_2026-12-11.md)


def _plain_int8(N):
    out = np.zeros((len(N), 4), np.int8)
    out[:, :3] = np.clip(np.rint(N * 127), -127, 127)
    return out
