import type { z } from 'zod'
import type { Tool } from '../app/tools/tool.ts'

export type { Tool as WorkTool } from '../app/tools/tool.ts'

/** Share the host tool contract without activating the legacy repository runtime. */
export const workTool = <S extends z.ZodType>(definition: Tool<S>): Tool => definition as unknown as Tool
