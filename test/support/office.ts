import { loadOffice, type Office } from "../../src/office.ts";
import { run } from "./effect.ts";

/** The office at `dir`, read as the CLI reads it. */
export const readOffice = (dir: string): Promise<Office> => run(loadOffice(dir));
