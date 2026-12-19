import { readFileSync } from 'node:fs'
import path from 'node:path'
import { IMAGE_READ_PROMPT, IMAGE_READ_SCHEMA, MAX_IMAGE_BYTES, imageOutcome } from '@/lib/ai/image-read'
import { readImageJson } from '@/lib/ai/provider'
import { sniffMedia } from '@/lib/meta/media'

/**
 * WHAT READING ONE IMAGE COSTS, AT LOW AND AT HIGH DETAIL (19 December 2026).
 *
 *   npm run image:measure -- --file=<path to a STAFF image>
 *
 * One call at each detail level with the production reply provider
 * (AI_PROVIDER and its key from .env.local), exactly the call the pipeline
 * makes. Prints, per level: the tokens, the cost at --input-price and
 * --output-price (USD per million tokens; default 0.10 and 0.50, gpt-6-luna's
 * rows in model_pricing), the seconds it took, the category, and the summary
 * and the text it read, so a person can say whether the cheaper level reads
 * the text correctly. OPENAI_IMAGE_DETAIL then sets the level the app uses.
 *
 * NEVER A CUSTOMER'S IMAGE: a screenshot a member of staff made, or a stock
 * image. The image is read from disk here and sent to the provider; nothing
 * is written anywhere, and no usage row is recorded (no client is named).
 * It prints what the image says: don't redirect the output into the repository.
 */

try {
  process.loadEnvFile(path.join(process.cwd(), '.env.local'))
} catch {
  // already in the environment
}

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3)

async function main() {
  const file = arg('file')
  if (!file) throw new Error('give a staff image: --file=<path>')
  const bytes = readFileSync(file)
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error(`the image is over ${MAX_IMAGE_BYTES} bytes: the app would not read it`)
  const mimeType = sniffMedia(bytes)
  if (!mimeType?.startsWith('image/')) throw new Error('not a JPEG, PNG or WebP by its own bytes: the app would not read it')
  const inputPrice = Number(arg('input-price') ?? 0.1)
  const outputPrice = Number(arg('output-price') ?? 0.5)
  console.log(`image: ${bytes.length} bytes, ${mimeType}`)

  for (const detail of ['low', 'high'] as const) {
    const started = performance.now()
    const { json, tokens, model } = await readImageJson({ systemPrompt: IMAGE_READ_PROMPT, image: { bytes, mimeType }, detail, responseSchema: IMAGE_READ_SCHEMA })
    const seconds = (performance.now() - started) / 1000
    const cost = (tokens.promptTokens * inputPrice + tokens.completionTokens * outputPrice) / 1_000_000
    const outcome = imageOutcome(json)
    console.log(`\n${detail} detail (${model})`)
    console.log(`  tokens   ${tokens.promptTokens} in, ${tokens.completionTokens} out`)
    console.log(`  cost     $${cost.toFixed(6)}`)
    console.log(`  latency  ${seconds.toFixed(1)} s`)
    console.log(`  category ${outcome.stored.category}  (the app would: ${outcome.action})`)
    if (outcome.action === 'answer') {
      console.log(`  summary  ${outcome.description.summary}`)
      console.log(`  text     ${outcome.description.text}`)
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
