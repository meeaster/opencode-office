import { createHash } from "node:crypto";

type Archive = { repo: string; commit: string; sha256: string; into: string };

export const archives: Array<Archive> = [
  { repo: "ohmyzsh/ohmyzsh", commit: "6010fb6260f359e71d99ba25f05f9215809b3ed2", sha256: "c4fa7d0d075839768059ea44c35ca6513d69f1b64c744fbc259afa1d1dae2abd", into: "ohmyzsh" },
  { repo: "romkatv/powerlevel10k", commit: "604f19a9eaa18e76db2e60b8d446d5f879065f90", sha256: "65589f0a58cdc4ed4ef0fb67a732a800e9605e81ea61dc41643fee6f0f3dc259", into: "ohmyzsh/custom/themes/powerlevel10k" },
  { repo: "zsh-users/zsh-autosuggestions", commit: "85919cd1ffa7d2d5412f6d3fe437ebdbeeec4fc5", sha256: "20665e469e720e674964a66854d5534b9af78cdfd438512746ecd1ade8e819ce", into: "ohmyzsh/custom/plugins/zsh-autosuggestions" },
  { repo: "fdellwing/zsh-bat", commit: "467337613c1c220c0d01d69b19d2892935f43e9f", sha256: "bbc6feb06254c84bae7560232a96626b63041b5222a55ee271d36bd9299f6c24", into: "ohmyzsh/custom/plugins/zsh-bat" },
  { repo: "zdharma-continuum/fast-syntax-highlighting", commit: "3d574ccf48804b10dca52625df13da5edae7f553", sha256: "20481200fdd23fe15df1e4ff77cfa778b2278cd43786befff9e406c031461ae5", into: "ohmyzsh/custom/plugins/fast-syntax-highlighting" },
];

export const release = createHash("sha256").update(JSON.stringify(archives)).digest("hex").slice(0, 16);
export const marker = `release-${release}.json`;
