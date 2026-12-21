const sharp = require("sharp");

const HORSE_IMAGE_WIDTH = 1024;
const HORSE_IMAGE_HEIGHT = 768;
const HORSE_IMAGE_BACKGROUND = { r: 245, g: 237, b: 220, alpha: 1 };

async function normalizeHorseImage(buffer) {
  if (!buffer) return null;

  return sharp(buffer)
    .rotate()
    .resize(HORSE_IMAGE_WIDTH, HORSE_IMAGE_HEIGHT, {
      fit: "contain",
      background: HORSE_IMAGE_BACKGROUND,
    })
    .jpeg({ quality: 78, mozjpeg: true })
    .toBuffer();
}

module.exports = normalizeHorseImage;
