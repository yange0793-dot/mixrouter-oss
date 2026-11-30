"""Encode a still image without resizing. Input/output are private pipes."""
import io
import sys
import warnings

from PIL import Image


Image.MAX_IMAGE_PIXELS = 24_000_000
warnings.simplefilter("error", Image.DecompressionBombWarning)


def compress(raw, source_format, target, enforce_cap):
    with Image.open(io.BytesIO(raw), formats=[source_format]) as image:
        if getattr(image, "n_frames", 1) != 1:
            return b""
        image.load()
        if image.mode not in ("1", "L", "LA", "P", "RGB", "RGBA"):
            return b""

        metadata = {}
        if image.info.get("icc_profile"):
            metadata["icc_profile"] = image.info["icc_profile"]
        orientation = image.getexif().get(274, 1)
        if orientation in range(2, 9):
            exif = Image.Exif()
            exif[274] = orientation
            metadata["exif"] = exif.tobytes()

        has_alpha = (
            "A" in image.getbands() or "transparency" in image.info
        ) and image.convert("RGBA").getchannel("A").getextrema()[0] < 255

        def encode(output_format, **opts):
            output = io.BytesIO()
            image.save(output, output_format, **opts, **metadata)
            return output.getvalue()

        if source_format == "PNG" and (has_alpha or image.mode in ("P", "1")):
            result = encode("PNG", optimize=True)
            return result if len(result) <= target else b""

        qualities = (90, 82, 72, 60, 48, 36, 28) if enforce_cap else (90,)
        for quality in qualities:
            if source_format == "WEBP":
                result = encode("WEBP", quality=quality, method=4)
            else:
                if image.mode not in ("L", "RGB"):
                    image = image.convert("L" if image.mode == "LA" else "RGB")
                try:
                    result = encode("JPEG", quality=quality, subsampling=0, optimize=True)
                except OSError:
                    # A dense image can exhaust Pillow's optimized JPEG buffer.
                    result = encode("JPEG", quality=quality, subsampling=0)
            if len(result) <= target:
                return result
        return b""


if __name__ == "__main__":
    try:
        source, target, cap = sys.argv[1:]
        result = compress(sys.stdin.buffer.read(), source, int(target), cap == "1")
        sys.stdout.buffer.write(result)
    except (OSError, ValueError, Image.DecompressionBombError, Image.DecompressionBombWarning):
        pass  # Keep the original when the format cannot be encoded safely.
