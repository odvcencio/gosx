  // Radiance HDR parsing helpers for Scene3D environment maps.
  //
  // Kept separate from the WebGL renderer so format decoding is testable and
  // reusable by WebGL/WebGPU texture pipelines.

  function sceneHDRReadLine(bytes, cursor) {
    var start = cursor.offset;
    while (cursor.offset < bytes.length && bytes[cursor.offset] !== 10) {
      cursor.offset++;
    }
    var end = cursor.offset;
    if (cursor.offset < bytes.length && bytes[cursor.offset] === 10) {
      cursor.offset++;
    }
    if (end > start && bytes[end - 1] === 13) {
      end--;
    }
    var out = "";
    for (var i = start; i < end; i++) {
      out += String.fromCharCode(bytes[i]);
    }
    return out;
  }

  function sceneHDRRGBEToFloat(out, outOffset, r, g, b, e) {
    if (!e) {
      out[outOffset] = 0;
      out[outOffset + 1] = 0;
      out[outOffset + 2] = 0;
      return;
    }
    var scale = Math.pow(2, e - 136);
    out[outOffset] = r * scale;
    out[outOffset + 1] = g * scale;
    out[outOffset + 2] = b * scale;
  }

  function sceneHDRParseResolution(line) {
    var match = /^\s*([+-])Y\s+(\d+)\s+([+-])X\s+(\d+)\s*$/.exec(String(line || ""));
    if (!match) {
      match = /^\s*([+-])X\s+(\d+)\s+([+-])Y\s+(\d+)\s*$/.exec(String(line || ""));
      if (!match) {
        return null;
      }
      // X-major: scanlines run along Y. Keep the axis order and both signs
      // so pixels can be mapped to canonical (top row, left-to-right) order.
      return {
        width: Math.max(0, parseInt(match[2], 10) || 0),
        height: Math.max(0, parseInt(match[4], 10) || 0),
        xMajor: true,
        xSign: match[1] === "-" ? -1 : 1,
        ySign: match[3] === "-" ? -1 : 1,
      };
    }
    return {
      width: Math.max(0, parseInt(match[4], 10) || 0),
      height: Math.max(0, parseInt(match[2], 10) || 0),
      xMajor: false,
      xSign: match[3] === "-" ? -1 : 1,
      ySign: match[1] === "-" ? -1 : 1,
    };
  }

  // Reorder decoded pixels from stored scan order to canonical order
  // (top row first, left to right within a row). Stored order follows the
  // declared resolution axes: the first axis advances slowest (scanlines),
  // and a '+' sign on Y (or X) means that axis increases from the bottom
  // (or right), so stored order runs bottom-up (or right-to-left).
  function sceneHDRCanonicalize(data, resolution) {
    var width = resolution.width;
    var height = resolution.height;
    if (!resolution.xMajor && resolution.xSign > 0 && resolution.ySign < 0) {
      return data;
    }
    var out = new Float32Array(data.length);
    for (var stored = 0; stored < width * height; stored++) {
      var storedX;
      var storedY;
      if (resolution.xMajor) {
        storedX = Math.floor(stored / height);
        storedY = stored % height;
      } else {
        storedX = stored % width;
        storedY = Math.floor(stored / width);
      }
      var canonicalX = resolution.xSign > 0 ? storedX : width - 1 - storedX;
      var canonicalY = resolution.ySign < 0 ? storedY : height - 1 - storedY;
      var src = stored * 3;
      var dst = (canonicalY * width + canonicalX) * 3;
      out[dst] = data[src];
      out[dst + 1] = data[src + 1];
      out[dst + 2] = data[src + 2];
    }
    return out;
  }

  function sceneHDRDecodeRawRGBE(bytes, offset, width, height) {
    var count = width * height;
    if (bytes.length - offset < count * 4) {
      throw new Error("Radiance HDR data is truncated");
    }
    var data = new Float32Array(count * 3);
    for (var i = 0; i < count; i++) {
      var src = offset + i * 4;
      sceneHDRRGBEToFloat(data, i * 3, bytes[src], bytes[src + 1], bytes[src + 2], bytes[src + 3]);
    }
    return data;
  }

  function sceneHDRDecodeRLEScanlines(bytes, offset, width, height) {
    var data = new Float32Array(width * height * 3);
    var scanline = new Uint8Array(width * 4);
    var cursor = offset;

    for (var y = 0; y < height; y++) {
      if (cursor + 4 > bytes.length) {
        throw new Error("Radiance HDR scanline is truncated");
      }
      var b0 = bytes[cursor++];
      var b1 = bytes[cursor++];
      var b2 = bytes[cursor++];
      var b3 = bytes[cursor++];
      var scanWidth = (b2 << 8) | b3;
      if (b0 !== 2 || b1 !== 2 || scanWidth !== width) {
        return sceneHDRDecodeRawRGBE(bytes, offset, width, height);
      }

      for (var channel = 0; channel < 4; channel++) {
        var x = 0;
        while (x < width) {
          if (cursor >= bytes.length) {
            throw new Error("Radiance HDR RLE data is truncated");
          }
          var code = bytes[cursor++];
          if (code > 128) {
            var run = code - 128;
            if (cursor >= bytes.length || x + run > width) {
              throw new Error("Radiance HDR RLE run is invalid");
            }
            var value = bytes[cursor++];
            for (var ri = 0; ri < run; ri++) {
              scanline[(x + ri) * 4 + channel] = value;
            }
            x += run;
          } else {
            var literal = code;
            if (literal === 0 || cursor + literal > bytes.length || x + literal > width) {
              throw new Error("Radiance HDR RLE literal is invalid");
            }
            for (var li = 0; li < literal; li++) {
              scanline[(x + li) * 4 + channel] = bytes[cursor++];
            }
            x += literal;
          }
        }
      }

      for (var px = 0; px < width; px++) {
        var src = px * 4;
        var dst = (y * width + px) * 3;
        sceneHDRRGBEToFloat(data, dst, scanline[src], scanline[src + 1], scanline[src + 2], scanline[src + 3]);
      }
    }

    return data;
  }

  function sceneParseRadianceHDR(arrayBuffer) {
    var bytes = arrayBuffer instanceof Uint8Array
      ? arrayBuffer
      : new Uint8Array(arrayBuffer || []);
    var cursor = { offset: 0 };
    var first = sceneHDRReadLine(bytes, cursor);
    if (first.indexOf("#?RADIANCE") !== 0 && first.indexOf("#?RGBE") !== 0) {
      throw new Error("unsupported Radiance HDR header");
    }

    var resolution = null;
    for (var guard = 0; guard < 128 && cursor.offset < bytes.length; guard++) {
      var line = sceneHDRReadLine(bytes, cursor);
      var parsed = sceneHDRParseResolution(line);
      if (parsed) {
        resolution = parsed;
        break;
      }
    }
    if (!resolution || resolution.width <= 0 || resolution.height <= 0) {
      throw new Error("Radiance HDR resolution is missing");
    }
    if (resolution.width > 4096 || resolution.height > 2048) {
      throw new Error("Radiance HDR exceeds Scene3D size limit");
    }

    // RLE scanlines follow the stored axis order: an X-major file scans
    // along Y, so each scanline holds `height` pixels and there are
    // `width` of them.
    var scanWidth = resolution.xMajor ? resolution.height : resolution.width;
    var scanCount = resolution.xMajor ? resolution.width : resolution.height;
    var storedData = (scanWidth >= 8 && scanWidth <= 32767)
      ? sceneHDRDecodeRLEScanlines(bytes, cursor.offset, scanWidth, scanCount)
      : sceneHDRDecodeRawRGBE(bytes, cursor.offset, scanWidth, scanCount);
    var data = sceneHDRCanonicalize(storedData, resolution);
    return {
      width: resolution.width,
      height: resolution.height,
      data: data,
    };
  }

  function scenePBRLinearHDRPixels(parsed) {
    var width = Math.max(1, Math.floor((parsed && parsed.width) || 1) || 1);
    var height = Math.max(1, Math.floor((parsed && parsed.height) || 1) || 1);
    var source = parsed && parsed.data;
    var pixels = new Float32Array(width * height * 4);
    for (var i = 0, j = 0; i < width * height; i++, j += 3) {
      var r = source && source[j];
      var g = source && source[j + 1];
      var b = source && source[j + 2];
      pixels[i * 4] = typeof r === "number" && isFinite(r) && r > 0 ? r : 0;
      pixels[i * 4 + 1] = typeof g === "number" && isFinite(g) && g > 0 ? g : 0;
      pixels[i * 4 + 2] = typeof b === "number" && isFinite(b) && b > 0 ? b : 0;
      pixels[i * 4 + 3] = 1;
    }
    return { width: width, height: height, pixels: pixels };
  }

  var _wgpuHalfF32 = new Float32Array(1);
  var _wgpuHalfU32 = new Uint32Array(_wgpuHalfF32.buffer);
  function wgpuFloatToHalf(value) {
    var v = typeof value === "number" && isFinite(value) && value > 0 ? value : 0;
    if (!v || v >= 65520) return v ? 0x7bff : 0;
    _wgpuHalfF32[0] = v;
    var bits = _wgpuHalfU32[0];
    var exp = ((bits >>> 23) & 0xff) - 127;
    if (exp > 15) return 0x7bff;
    var mant = bits & 0x7fffff;
    if (exp >= -14) {
      var rounded = mant >>> 13;
      var rem = mant & 0x1fff;
      if (rem > 0x1000 || (rem === 0x1000 && (rounded & 1))) rounded++;
      if (rounded > 0x3ff) {
        rounded = 0;
        exp++;
        if (exp > 15) return 0x7bff;
      }
      return ((exp + 15) << 10) | rounded;
    }
    if (exp < -25) return 0;
    var shifted = (mant | 0x800000) >>> (-1 - exp);
    var shift = -1 - exp;
    var mask = (1 << shift) - 1;
    var remainder = (mant | 0x800000) & mask;
    var halfway = 1 << (shift - 1);
    if (remainder > halfway || (remainder === halfway && (shifted & 1))) shifted++;
    return shifted > 0x7bff ? 0x7bff : shifted;
  }
  function wgpuHDRHalfPixels(parsed) {
    var w = Math.max(1, Math.floor((parsed && parsed.width) || 1) || 1);
    var h = Math.max(1, Math.floor((parsed && parsed.height) || 1) || 1);
    var src = parsed && parsed.data, n = w * h, out = new Uint16Array(n * 4);
    for (var i = 0, j = 0; i < n; i++, j += 3) {
      out[i * 4] = wgpuFloatToHalf(src ? src[j] : 0);
      out[i * 4 + 1] = wgpuFloatToHalf(src ? src[j + 1] : 0);
      out[i * 4 + 2] = wgpuFloatToHalf(src ? src[j + 2] : 0);
      out[i * 4 + 3] = 0x3c00;
    }
    return { width: w, height: h, data: out };
  }

  if (typeof window !== "undefined") {
    window.__gosx_scene3d_resource_api = Object.assign(window.__gosx_scene3d_resource_api || {}, {
      parseRadianceHDR: sceneParseRadianceHDR,
    });
    window.__gosx_scene3d_hdr_api = {
      parse: sceneParseRadianceHDR,
      linear: scenePBRLinearHDRPixels,
      half: wgpuHDRHalfPixels,
    };
  }
