"""Write the render-check assets (a valid one-triangle GLB plus JSON/CSV/GeoJSON) into argv[1]."""
import csv, json, os, random, struct, sys
out = sys.argv[1]
os.makedirs(out, exist_ok=True)
pos = struct.pack('<9f', 0, 0, 0, 1, 0, 0, 0, 1, 0)
idx = struct.pack('<3H', 0, 1, 2) + b'\x00\x00'
binbuf = pos + idx
gltf = {"asset": {"version": "2.0"}, "scene": 0, "scenes": [{"nodes": [0]}], "nodes": [{"mesh": 0}],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0}, "indices": 1}]}],
        "buffers": [{"byteLength": len(binbuf)}],
        "bufferViews": [{"buffer": 0, "byteOffset": 0, "byteLength": 36, "target": 34962},
                        {"buffer": 0, "byteOffset": 36, "byteLength": 6, "target": 34963}],
        "accessors": [{"bufferView": 0, "componentType": 5126, "count": 3, "type": "VEC3", "min": [0, 0, 0], "max": [1, 1, 0]},
                      {"bufferView": 1, "componentType": 5123, "count": 3, "type": "SCALAR"}]}
j = json.dumps(gltf).encode(); j += b' ' * ((4 - len(j) % 4) % 4)
glb = b'glTF' + struct.pack('<II', 2, 12 + 8 + len(j) + 8 + len(binbuf)) + struct.pack('<I', len(j)) + b'JSON' + j + struct.pack('<I', len(binbuf)) + b'BIN\x00' + binbuf
open(os.path.join(out, 'tri.glb'), 'wb').write(glb)
random.seed(1)
json.dump([{"weight": random.randint(50, 90), "height": random.randint(150, 195), "group": random.choice("ab")} for _ in range(40)], open(os.path.join(out, 'measurements.json'), 'w'))
json.dump([{"name": f"r{i}", "value": i * 3} for i in range(120)], open(os.path.join(out, 'rows.json'), 'w'))
with open(os.path.join(out, 'sales.csv'), 'w', newline='') as f:
    w = csv.writer(f); w.writerow(["region", "revenue"])
    for r in ["N", "S", "E", "W"] * 5: w.writerow([r, random.randint(1, 99)])
json.dump({"type": "FeatureCollection", "features": [{"type": "Feature", "properties": {"n": "A"}, "geometry": {"type": "Point", "coordinates": [-0.09, 51.505]}}]}, open(os.path.join(out, 'sites.geojson'), 'w'))
