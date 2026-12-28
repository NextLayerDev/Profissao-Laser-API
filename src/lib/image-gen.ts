import sharp from 'sharp';
import {
	type ApiSizeLimits,
	currentImageModelId,
	EDIT_IMAGE_MODELS,
	type EdicaoDeFoto,
	findImageModel,
	getDefaultImageModelId,
	type ImageModelEntry,
} from './image-models-catalog.js';
import { type GeminiImageMessage, openrouter } from './openrouter.js';
import {
	type AtribuicaoOpenRouter,
	tituloOpenRouter,
	usuarioOpenRouter,
} from './openrouter-custo.js';
import { ToolEngineError } from './tool-errors.js';

/**
 * Geração de imagem (texto→imagem) para a Fábrica de Tools — reusa o MESMO
 * cliente OpenRouter + o parser de resposta do `editor-ai`/`previa` (Gemini
 * image), que já roda em produção. Devolve a imagem normalizada em PNG (buffer
 * + data URL pra preview). Modelo configurável por env, com default no já usado.
 */

/**
 * Qual modelo uma geração VAI de fato usar, dado (ou não) o override da tool.
 * Exportado para quem precisa REGISTRAR a escolha — a galeria do Estúdio grava
 * o modelo de cada imagem, e gravar `null` quando o admin não escolheu nada
 * seria arquivar uma informação falsa: alguma coisa gerou aquela imagem.
 *
 * Default vem do catálogo (`getDefaultImageModelId`) — única fonte de verdade;
 * antes havia uma constante hardcoded separada que só coincidia com o
 * `default:true` do catálogo por manutenção manual.
 */
export function resolveImageModel(override?: string): string {
	const trimmed = override?.trim();
	if (trimmed) return currentImageModelId(trimmed);
	const envOverride = process.env.OPENROUTER_IMAGE_MODEL?.trim();
	if (envOverride) return currentImageModelId(envOverride);
	return getDefaultImageModelId();
}
// 240s: o topo de qualidade da OpenAI (gpt-5.4-image-2) faz reasoning + imagem
// e leva ~150-180s por geração; o gpt-5-image ~100s. Ambos estouravam tetos
// menores → 504. O gateway (undici + proxy timeout explícito) e o front (sem
// timeout) acomodam. Gemini continua ~15s.
const GEN_TIMEOUT_MS = 240_000;
const MAX_OUTPUT_BYTES = 20 * 1_000_000; // 20 MB de teto na imagem gerada

/** Maior divisor comum (pra reduzir W×H a uma proporção limpa no prompt). */
function gcdOf(a: number, b: number): number {
	return b === 0 ? a : gcdOf(b, a % b);
}

/** `"21:9"` → `21/9`. Presets sempre vêm como `"W:H"` (nunca `"auto"` aqui —
 * chamador filtra antes). */
function parseAspectRatioPreset(preset: string): number {
	const [w, h] = preset.split(':').map(Number);
	return w / h;
}

/**
 * Preset de `aspect_ratio` mais próximo do alvo W×H, entre os aceitos por
 * ESTE modelo especificamente (cada modelo do catálogo tem um conjunto
 * diferente — ex.: `gemini-3.1-flash-image` vai até 8:1, os demais só 21:9).
 * Distância em escala log — trata 2:1 e 1:2 simetricamente (distância linear
 * puxaria proporções extremas pro preset errado).
 */
export function nearestAspectRatioPreset(
	w: number,
	h: number,
	allowed: readonly string[],
): string | undefined {
	const candidates = allowed.filter((p) => p !== 'auto');
	if (candidates.length === 0) return undefined;
	const target = Math.log(w / h);
	let best = candidates[0];
	let bestDelta = Number.POSITIVE_INFINITY;
	for (const preset of candidates) {
		const delta = Math.abs(target - Math.log(parseAspectRatioPreset(preset)));
		if (delta < bestDelta) {
			bestDelta = delta;
			best = preset;
		}
	}
	return best;
}

/**
 * A MENOR faixa que já cobre o tamanho pedido — não a maior que o modelo aceita.
 *
 * ┌─ POR QUE ISTO MUDOU, E O QUE CUSTAVA ───────────────────────────────────┐
 * │ Esta função pedia SEMPRE o topo ('4K'), "priorizando nitidez". Só que o  │
 * │ `sharp.resize(outW, outH)` lá embaixo SEMPRE roda: o que vinha a mais    │
 * │ era comprado e jogado fora no mesmo pipeline. Pagávamos pixel para       │
 * │ deletar pixel.                                                          │
 * │                                                                          │
 * │ Medido no `POST /v1/images` real, aspecto 4:5, mesmo prompt:             │
 * │   gemini-3.1-flash-image  1K  928×1152   US$ 0,0675                     │
 * │                           2K  1856×2304  US$ 0,1024                     │
 * │                           4K  3712×4608  US$ 0,1527   ← o que pedíamos  │
 * │   gemini-3-pro-image      1K              US$ 0,1399                     │
 * │                           2K              US$ 0,1399  (mesmo preço!)    │
 * │                           4K              US$ 0,2465                     │
 * │                                                                          │
 * │ Um post 1080×1350 (1,46 MP) cabe em 2K (4,2 MP) com folga. Pedir 2K em  │
 * │ vez de 4K é 33% mais barato no flash e 43% no pro, e a imagem que chega  │
 * │ na tela é a MESMA — porque ela é reduzida para 1080×1350 de qualquer     │
 * │ jeito. Nitidez não se perde: reduzir de 1856 para 1080 é downscale.      │
 * └─────────────────────────────────────────────────────────────────────────┘
 *
 * A faixa é ÁREA, não lado: medido, `1K` ≈ 1024², `2K` ≈ 2048², `4K` ≈ 4096²
 * (cada degrau é 4× os pixels do anterior). O provedor gasta essa área NA
 * PROPORÇÃO que a gente pedir — 2K em 4:5 volta 1856×2304, em 9:16 volta
 * 1536×2752, em 4:3 volta 2400×1792. Todas ≈ 4,2 MP.
 *
 * ┌─ POR QUE ÁREA SOZINHA NÃO BASTA (e voltava a inventar pixel) ───────────┐
 * │ A proporção que a gente pede não é a do alvo: é o PRESET mais próximo   │
 * │ (`nearestAspectRatioPreset`). Quando o alvo não casa com nenhum preset, │
 * │ "a área cobre" NÃO implica "os dois lados cobrem", e aí o               │
 * │ `sharp.resize(fit:'cover')` lá embaixo vira AMPLIAÇÃO — exatamente o    │
 * │ que esta função existe para evitar.                                     │
 * │                                                                          │
 * │ Caso concreto e vivo: `prompts_magicos` tem a criação "copo 360°" de    │
 * │ 2905×1122 (2,59:1). O preset mais próximo é 16:9, e 2K em 16:9 é        │
 * │ 2752×1536 — 2752 < 2905, então o lado longo é ampliado. Pela área,      │
 * │ 3,26 MP < 4,19 MP, "cabia". Não cabia.                                  │
 * │                                                                          │
 * │ Por isso a conta agora é sobre os DOIS LADOS da entrega nativa estimada │
 * │ (área da faixa distribuída na proporção pedida), e não sobre a área.    │
 * └─────────────────────────────────────────────────────────────────────────┘
 *
 * Sem tamanho pedido (o chamador não sabe o alvo), cai no comportamento
 * antigo — o topo — porque aí não dá para provar que sobra pixel.
 */
const RESOLUTION_PRIORITY = ['4K', '2K', '1K', '512'];
/** Área nominal de cada faixa, em pixels. */
const RESOLUTION_AREA: Record<string, number> = {
	'512': 512 * 512,
	'1K': 1024 * 1024,
	'2K': 2048 * 2048,
	'4K': 4096 * 4096,
};

/**
 * Entrega nativa ESTIMADA de uma faixa numa dada proporção: a área da faixa
 * distribuída em `ratio` (= largura/altura). Bate com o medido dentro de ~2%
 * (o provedor arredonda para múltiplos de 32/64), e a comparação abaixo é
 * `>=` sobre lados, então o erro de arredondamento só nos deixa mais
 * conservadores — nunca menos.
 */
export function ladosNativosDaFaixa(
	area: number,
	ratio: number,
): { w: number; h: number } {
	if (!(area > 0) || !(ratio > 0) || !Number.isFinite(ratio)) {
		return { w: 0, h: 0 };
	}
	return { w: Math.sqrt(area * ratio), h: Math.sqrt(area / ratio) };
}

function bestResolution(
	allowed?: readonly string[],
	outW?: number,
	outH?: number,
	/**
	 * A proporção que VAI ser pedida (o preset escolhido, ex.: `'16:9'`).
	 * Ausente = o provedor decide o formato sozinho; aí a melhor estimativa é
	 * que ele entregue no formato do alvo, e a conta degenera exatamente na
	 * comparação de área que existia antes.
	 */
	aspectPreset?: string,
): string | undefined {
	if (!allowed?.length) return undefined;
	const maior = RESOLUTION_PRIORITY.find((r) => allowed.includes(r));
	if (!outW || !outH || outW <= 0 || outH <= 0) return maior;

	const ratio =
		aspectPreset && aspectPreset !== 'auto'
			? parseAspectRatioPreset(aspectPreset)
			: outW / outH;

	// Da menor para a maior: a primeira em que NENHUM DOS DOIS LADOS precisa ser
	// ampliado é a que compramos.
	const menorQueCobre = [...RESOLUTION_PRIORITY].reverse().find((r) => {
		if (!allowed.includes(r)) return false;
		const nativo = ladosNativosDaFaixa(RESOLUTION_AREA[r] ?? 0, ratio);
		return nativo.w >= outW && nativo.h >= outH;
	});
	// Nenhuma cobre (alvo gigante): o topo é o melhor que dá, e o resize vira
	// upscale — que é o que já acontecia antes desta função existir.
	return menorQueCobre ?? maior;
}

/**
 * Fração de ÁREA que o `fit:'cover'` vai jogar fora, em %, dada a saída nativa
 * do modelo e o alvo. `cover` escala pelo MAIOR fator e apara o excedente
 * centralizado — então o que sobra da imagem original é o retângulo do alvo
 * inscrito na nativa. Só para log: a decisão de cortar já foi tomada.
 */
export function pctDescartadoNoCover(
	nativeW: number,
	nativeH: number,
	outW: number,
	outH: number,
): number {
	if (nativeW <= 0 || nativeH <= 0 || outW <= 0 || outH <= 0) return 0;
	const escala = Math.max(outW / nativeW, outH / nativeH);
	const usadaW = Math.min(nativeW, outW / escala);
	const usadaH = Math.min(nativeH, outH / escala);
	const mantida = (usadaW * usadaH) / (nativeW * nativeH);
	return Number(((1 - mantida) * 100).toFixed(2));
}

/** Os tiers de `quality` que a família GPT aceita no `/v1/images`. */
export type ImageQuality = 'auto' | 'low' | 'medium' | 'high';

/**
 * `quality` que vai no corpo, quando o modelo aceita — senão omite.
 *
 * Padrão `'medium'`, e não mais `'high'`: o `gpt-5.4-image-2` em `high` custava
 * ~US$ 0,15 por imagem e era pedido SEMPRE, inclusive nas tools em que a arte
 * vira gravação a laser num quadrado de 5 cm. A tool que precisa do topo pede
 * `quality: 'high'` no próprio nó `ai.generate_image` da definition — é o
 * override por ferramenta (`pedida`). Um tier que o modelo não aceita é
 * ignorado: mandar mesmo assim seria 400 no provedor.
 */
export function bestQuality(
	allowed?: readonly string[],
	pedida?: ImageQuality,
): string | undefined {
	if (!allowed?.length) return undefined;
	if (pedida && allowed.includes(pedida)) return pedida;
	return allowed.includes('medium') ? 'medium' : undefined;
}

interface UnifiedImagesResponse {
	success?: boolean;
	error?: { message?: string };
	data?: Array<{ b64_json?: string; media_type?: string }>;
}

/**
 * Lead das referências na rota `/v1/images`.
 *
 * O `TEXT_LEAD` fala em "as imagens ACIMA" porque no `/chat/completions` as
 * refs são content-parts que vêm antes do texto DENTRO da mesma mensagem. Aqui
 * elas viajam num campo separado (`input_references`), então não existe "acima"
 * — mesma intenção, palavra certa. Reaproveitar o TEXT_LEAD literal mandaria o
 * modelo procurar uma imagem numa posição que não existe.
 */
const REFS_LEAD_UNIFIED =
	'Siga EXATAMENTE estas instruções. O texto abaixo é autoritativo; as imagens de referência enviadas são apenas referência de assunto/estilo quando o texto permitir:';

/**
 * O `size` livre ("LxA") para um modelo com `apiSize` (o `gpt-5.4-image-2`):
 * o próprio alvo, ajustado aos limites do provedor. Sem isto a família GPT
 * voltava em ~1536 px e o resize final AMPLIAVA a arte (o copo 360° de
 * 2905×1122 saía de 1536×656 — ~2× de pixel inventado).
 *
 * 1. Proporção acima do teto (3:1): mantém o lado MAIOR e engorda o menor.
 *    O `fit:'cover'` do fim apara a sobra — reduz, nunca amplia.
 * 2. Acima do lado máximo ou dos pixels máximos: reduz mantendo a proporção.
 *    Abaixo dos pixels mínimos: aumenta (o resize do fim reduz de volta).
 * 3. Cada lado no múltiplo mais próximo, e o arredondamento nunca sai dos
 *    limites (o provedor recusa 2912×1121 com 400).
 */
export function sizeParaApi(
	w: number,
	h: number,
	lim: ApiSizeLimits,
): { width: number; height: number } {
	let lw = w;
	let lh = h;
	if (lw / lh > lim.maxProporcao) lh = lw / lim.maxProporcao;
	else if (lh / lw > lim.maxProporcao) lw = lh / lim.maxProporcao;

	const area = lw * lh;
	const escala =
		area < lim.minPixels
			? Math.sqrt(lim.minPixels / area)
			: Math.min(
					1,
					lim.maxLado / Math.max(lw, lh),
					Math.sqrt(lim.maxPixels / area),
				);
	lw *= escala;
	lh *= escala;

	const m = lim.multiplo;
	const passos = (v: number, arred: (x: number) => number) =>
		Math.max(m, arred(v / m) * m);
	let width = passos(lw, Math.round);
	let height = passos(lh, Math.round);
	// O arredondamento para o mais próximo pode estourar um teto por um
	// múltiplo: aí aquele lado vai para baixo (ou, no piso de pixels, para cima).
	if (width > lim.maxLado) width = passos(lim.maxLado, Math.floor);
	if (height > lim.maxLado) height = passos(lim.maxLado, Math.floor);
	if (width * height > lim.maxPixels) {
		width = passos(lw, Math.floor);
		height = passos(lh, Math.floor);
	}
	if (width * height < lim.minPixels) {
		width = passos(lw, Math.ceil);
		height = passos(lh, Math.ceil);
	}
	if (width / height > lim.maxProporcao)
		width = passos(height * lim.maxProporcao, Math.floor);
	else if (height / width > lim.maxProporcao)
		height = passos(width * lim.maxProporcao, Math.floor);
	return { width, height };
}

/**
 * Gera via o endpoint dedicado `POST /v1/images` da OpenRouter (Unified Image
 * API), em vez do `/chat/completions` legado. Só é chamado quando o modelo
 * tem `unifiedImagesApi:true` no catálogo (confirmado empiricamente pra todo
 * o catálogo atual em 2026-08-01 — ver comentário em `image-models-catalog.ts`).
 *
 * Por que isso resolve o corte/qualidade: diferente do `/chat/completions`
 * (que só aceita um texto de instrução de formato, sem parâmetro real), esse
 * endpoint aceita `aspect_ratio`/`resolution` de verdade pra família Gemini
 * (testado: pedir 16:9 devolveu 1344×768 — genuinamente widescreen, não
 * quadrado cortado depois; pedir 4K devolveu 5504×3072, bem acima do teto de
 * ~1536px que o `/chat/completions` entregava por padrão) e `quality` de
 * verdade pra família GPT (que não aceita aspect_ratio/resolution; o tamanho dela vai
 * por `size` quando o modelo tem `apiSize` — ver `sizeParaApi`). Imagens de referência vão em `input_references`, mesmo formato
 * de content-part já usado no `/chat/completions` (`{type:'image_url',
 * image_url:{url}}`), confirmado aceito em teste real.
 */
async function generateViaUnifiedImagesApi(opts: {
	model: string;
	prompt: string;
	refs: Buffer[];
	signal: AbortSignal;
	entry: ImageModelEntry;
	outW?: number;
	outH?: number;
	quality?: ImageQuality;
	atribuicao?: AtribuicaoOpenRouter;
}): Promise<Buffer> {
	const { model, prompt, refs, signal, entry, outW, outH } = opts;
	const body: Record<string, unknown> = {
		model,
		prompt,
		output_format: 'png',
		...usuarioOpenRouter(opts.atribuicao?.tenantId),
	};
	if (outW && outH && entry.apiSize) {
		// Tamanho livre: vai SÓ o `size`. Com `aspect_ratio` junto o provedor
		// devolve 400 ("size conflicts with aspect_ratio").
		const { width, height } = sizeParaApi(outW, outH, entry.apiSize);
		body.size = `${width}x${height}`;
	} else {
		let aspectPreset: string | undefined;
		if (outW && outH && entry.apiAspectRatios?.length) {
			aspectPreset = nearestAspectRatioPreset(
				outW,
				outH,
				entry.apiAspectRatios,
			);
			body.aspect_ratio = aspectPreset;
		}
		// A faixa depende da proporção que acabamos de escolher: é ela que
		// decide como o provedor distribui os pixels da faixa entre largura e
		// altura.
		const resolution = bestResolution(
			entry.apiResolutions,
			outW,
			outH,
			aspectPreset,
		);
		if (resolution) body.resolution = resolution;
	}
	const quality = bestQuality(entry.apiQuality, opts.quality);
	if (quality) body.quality = quality;
	if (refs.length > 0) {
		body.input_references = refs.map((ref) => ({
			type: 'image_url',
			image_url: { url: `data:image/png;base64,${ref.toString('base64')}` },
		}));
	}

	if (process.env.DEBUG_IMAGE_GEN) {
		console.debug('[image-gen] calling OpenRouter /v1/images', {
			model,
			promptLen: prompt.length,
			refs: refs.length,
			aspectRatio: body.aspect_ratio,
			resolution: body.resolution,
			size: body.size,
			quality: body.quality,
		});
	}

	let res: Response;
	try {
		res = await fetch('https://openrouter.ai/api/v1/images', {
			method: 'POST',
			signal,
			headers: {
				Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
				'Content-Type': 'application/json',
				'HTTP-Referer':
					process.env.NEXT_PUBLIC_SITE_URL || 'http://localhost:3000',
				'X-Title': tituloOpenRouter(
					opts.atribuicao?.toolKey,
					'Prompts Mágicos',
				),
			},
			body: JSON.stringify(body),
		});
	} catch (err: unknown) {
		const e = err as { name?: string; message?: string };
		if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
			throw new ToolEngineError(504, 'Tempo esgotado na geração da imagem.');
		}
		throw new ToolEngineError(
			502,
			`Erro na geração de imagem: ${e?.message ?? 'falha de rede'}`,
		);
	}

	let payload: UnifiedImagesResponse;
	try {
		payload = (await res.json()) as UnifiedImagesResponse;
	} catch {
		throw new ToolEngineError(502, 'Resposta inválida da geração de imagem.');
	}
	if (!res.ok || payload.success === false) {
		if (res.status === 429) {
			throw new ToolEngineError(
				429,
				'Limite de requisições. Tente em alguns segundos.',
			);
		}
		throw new ToolEngineError(
			502,
			`O modelo não gerou imagem: ${payload.error?.message ?? `provedor retornou ${res.status}`}. Tente outro modelo ou ajuste o tema.`,
		);
	}
	const b64 = payload.data?.[0]?.b64_json;
	if (!b64) {
		throw new ToolEngineError(502, 'O modelo não gerou imagem. Ajuste o tema.');
	}
	const decoded = Buffer.from(b64, 'base64');
	if (decoded.byteLength === 0) {
		throw new ToolEngineError(502, 'Imagem gerada vazia.');
	}
	if (decoded.byteLength > MAX_OUTPUT_BYTES) {
		throw new ToolEngineError(502, 'Imagem gerada grande demais.');
	}
	return decoded;
}

/**
 * System prompt padrão de ADERÊNCIA: força o modelo a seguir o prompt do admin
 * palavra por palavra e a subordinar as referências ao texto. Genérico
 * (sem regras de domínio) pra valer pra todo `generateToolImage` — inclusive
 * filtros do Estúdio. As travas específicas (cores puras, enquadramento…) vêm
 * no próprio `prompt_script` do admin; aqui só garantimos que elas sejam
 * cumpridas e que as refs não as sobrescrevam.
 *
 * Overrides per-tool (via `definition.system_prompt` na Fábrica de Tools)
 * SUBSTITUEM este prompt — não concatenam. Decisão de arquitetura 2026-07-10.
 */
export const DEFAULT_IMAGE_SYSTEM_PROMPT = [
	'Você é um gerador de imagens de alta fidelidade.',
	'Siga EXATAMENTE as instruções de texto fornecidas pelo usuário — palavra por palavra.',
	'Toda restrição explícita no texto é OBRIGATÓRIA: cores, enquadramento, estilo, fundo, densidade, composição, preenchimento do canvas.',
	'NÃO adicione gradientes, sombreamento, tons de cinza, fotorrealismo, texturas extras ou elementos pedidos apenas como referência, A MENOS que o texto explicitamente os solicite.',
	'As imagens de referência (quando presentes) servem APENAS como referência de assunto/estilo, e SÓ quando o texto permitir. O texto é AUTORITATIVO e prevalece sobre qualquer referência.',
	'Preencha o canvas conforme instruído no texto. Não deixe margens vazias nem altere a composição salvo instrução expressa.',
	"Gere apenas a imagem solicitada. Não inclua texto explicativo, marca d'água nem bordas.",
].join(' ');

/**
 * Resolve o system prompt final. Se `override` for uma string não-vazia,
 * SUBSTITUI o default (decisão: replace total, não concat). Caso contrário
 * retorna o default laser.
 */
export function buildImageSystemPrompt(override?: string | null): string {
	if (override && override.trim().length > 0) return override;
	return DEFAULT_IMAGE_SYSTEM_PROMPT;
}

/**
 * Prefixo do user message: reposiciona o texto DEPOIS das refs e declara o
 * texto autoritativo. Em multimodal, o último segmento (texto) domina a atenção
 * — assim o prompt do admin não é sobreposto pelo estilo das referências.
 */
const TEXT_LEAD =
	'Siga EXATAMENTE estas instruções. O texto abaixo é autoritativo; as imagens acima são apenas referência de assunto/estilo quando o texto permitir:\n\n';

export interface GenImageResult {
	png: Buffer;
	/** data URL `image/png` pra preview inline (não cobra storage). */
	pngBase64: string;
}

async function downloadAsDataUrl(
	url: string,
	signal: AbortSignal,
): Promise<string> {
	const res = await fetch(url, { signal });
	if (!res.ok)
		throw new ToolEngineError(502, 'Falha ao baixar a imagem gerada.');
	const buf = Buffer.from(await res.arrayBuffer());
	if (buf.byteLength > MAX_OUTPUT_BYTES) {
		throw new ToolEngineError(502, 'Imagem gerada grande demais.');
	}
	const mime = res.headers.get('content-type') || 'image/png';
	return `data:${mime};base64,${buf.toString('base64')}`;
}

/**
 * Gera uma imagem a partir de `prompt` (+ até N imagens de referência). Lança
 * `ToolEngineError` em qualquer falha — o controller do motor faz refund da
 * invocação automaticamente, então o cliente nunca paga por uma geração falha.
 *
 * `opts.model` — override do modelo OpenRouter (vindo de `definition.model`
 * na Fábrica). Se ausente, usa o `default:true` do catálogo (ou
 * `OPENROUTER_IMAGE_MODEL` do env, se setado).
 *
 * `opts.systemPromptOverride` — substitui o system prompt laser padrão
 * (decisão: replace total). Se ausente/vazio, usa `DEFAULT_IMAGE_SYSTEM_PROMPT`.
 * Só se aplica no `/chat/completions` (ver `opts.rawPrompt` abaixo).
 *
 * `opts.rawPrompt` — quando true, manda SÓ a user message ao modelo: SEM system
 * prompt e SEM `TEXT_LEAD` (prefixo de refs). O sufixo `FORMATO OBRIGATÓRIO` de
 * dimensão CONTINUA sendo adicionado (é spec de formato, não intermediação de
 * estilo — vale pra todo modo). Escopado por tool (Prompts Mágicos curados) —
 * ai-extra não passa a flag e mantém o default.
 *
 * `opts.formatoReal` — roteia pro endpoint `POST /v1/images` quando o modelo
 * tem `unifiedImagesApi:true`, o que faz o pedido de proporção/resolução virar
 * PARÂMETRO em vez de frase.
 *
 * ┌─ POR QUE ISTO DEIXOU DE SER O MESMO INTERRUPTOR QUE `rawPrompt` ─────────┐
 * │ As duas flags respondem perguntas diferentes:                            │
 * │   `rawPrompt`   = "manda o texto do admin CRU?"   → decisão de ESTILO    │
 * │   `formatoReal` = "pede o formato como PARÂMETRO?" → decisão de FORMATO  │
 * │                                                                          │
 * │ Amarradas, uma tool que quer aderência (system prompt) não conseguia     │
 * │ pedir proporção de verdade. Foi exatamente o que aconteceu com o Ateliê  │
 * │ (`ai.image_studio`): ele nunca passou `rawPrompt`, então caía SEMPRE no  │
 * │ `/chat/completions`, onde a proporção é só uma frase no fim do prompt.   │
 * │                                                                          │
 * │ O preço disso, MEDIDO nos bytes (35 gerações frias, 2026-08-09):         │
 * │   • modelo GPT, pedido 9:16 → voltava 1024×1024 QUADRADO, e o            │
 * │     `fit:'cover'` jogava fora 43,75% da imagem (a alça da caneca some).  │
 * │     Pela `/v1/images` o mesmo pedido volta 1024×1536 e o descarte cai    │
 * │     pra 15,63% (e a 0,05% no `gpt-5.4-image-2`).                        │
 * │   • modelo Gemini, pedido 9:16 → voltava 768×1376 e o resize AUMENTAVA   │
 * │     pra 864×1536: 27% dos pixels finais eram inventados. Com             │
 * │     `aspect_ratio`+`resolution` reais a saída já cobre o alvo e o resize │
 * │     vira downscale — nenhum pixel inventado.                            │
 * └─────────────────────────────────────────────────────────────────────────┘
 *
 * Default: segue `rawPrompt` (retrocompatível — os Prompts Mágicos, que já
 * rodavam na rota nova, continuam byte a byte na mesma rota e com o mesmo
 * corpo). Passar `formatoReal:false` explicitamente força o caminho legado.
 *
 * ATENÇÃO: `/v1/images` NÃO tem papel `system` — é um campo `prompt` só. Numa
 * chamada com system prompt (Ateliê: aderência padrão e/ou o `style_system` do
 * estilo escolhido), o system é DOBRADO no início do prompt. Sem isso, migrar
 * o Ateliê pra cá apagaria o estilo em silêncio: trocaríamos um bug de formato
 * por um bug de estilo.
 *
 * `opts.fit` — estratégia do sharp resize final (sempre roda, em ambas as
 * rotas, pra garantir o pixel exato pedido): `'fill'` (default, legado —
 * distorce pro W×H exato) ou `'cover'` (crop sem distorção — usado com
 * `rawPrompt`; agora que o modelo recebe um hint real de proporção na maioria
 * dos casos, só precisa aparar uma sobra pequena, não corrigir um quadrado
 * bruto).
 */
export async function generateToolImage(
	prompt: string,
	refs: Buffer[] = [],
	signal?: AbortSignal,
	opts?: {
		model?: string;
		systemPromptOverride?: string;
		width?: number;
		height?: number;
		rawPrompt?: boolean;
		formatoReal?: boolean;
		fit?: 'fill' | 'cover' | 'contain';
		/** Override do tier `quality` (só família GPT). Ver `bestQuality`. */
		quality?: ImageQuality;
		/** Quem gastou, para o painel do OpenRouter. Ver `AtribuicaoOpenRouter`. */
		atribuicao?: AtribuicaoOpenRouter;
	},
): Promise<GenImageResult> {
	if (!process.env.OPENROUTER_API_KEY) {
		throw new ToolEngineError(
			503,
			'Geração de imagem indisponível (sem chave OpenRouter).',
		);
	}
	let text = prompt.trim();
	if (!text) throw new ToolEngineError(400, 'Prompt vazio.');

	// Dimensões EXATAS (arte de gravação a laser): passa a proporção pro modelo
	// no prompt (ele compõe PRAQUELE formato) e o tamanho exato é garantido no
	// pós (sharp resize). Sem este sufixo, o modelo gera ~quadrado e o sharp
	// `fit:'cover'` CORTA conteúdo pra encaixar — por isso o sufixo vale até no
	// `rawPrompt` (a dimensão é spec de formato, não intermediação de estilo).
	// `rawPrompt` continua sem system prompt e sem TEXT_LEAD; só este sufixo de
	// dimensão é adicionado ao prompt do admin.
	const outW = opts?.width;
	const outH = opts?.height;
	if (outW && outH) {
		const g = gcdOf(outW, outH) || 1;
		const ratio = `${outW / g}:${outH / g}`;
		const orient =
			outW > outH
				? 'horizontal (paisagem)'
				: outW < outH
					? 'vertical (retrato)'
					: 'quadrada';
		text = `${text}\n\nFORMATO OBRIGATÓRIO DA IMAGEM: proporção ${ratio} — orientação ${orient} (${outW}×${outH} px). Componha preenchendo TODO esse formato, sem margens/bordas vazias e sem distorcer.`;
	}

	const model = resolveImageModel(opts?.model);
	const modelEntry = findImageModel(model);
	const timeout = AbortSignal.timeout(GEN_TIMEOUT_MS);
	const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

	// Quem pede formato real (ou, por retrocompatibilidade, quem pede
	// `rawPrompt`) vai pra `/v1/images` — desde que o modelo esteja marcado
	// `unifiedImagesApi` no catálogo. Um modelo futuro sem a flag, ou um id
	// fora do catálogo (`findImageModel` devolve undefined), cai no
	// `/chat/completions` de sempre: melhor o formato-por-frase que um 404 no
	// meio de uma invocação já cobrada.
	const querFormatoReal = opts?.formatoReal ?? !!opts?.rawPrompt;
	const useUnifiedImagesApi = querFormatoReal && !!modelEntry?.unifiedImagesApi;

	let decoded: Buffer;
	if (useUnifiedImagesApi) {
		// `/v1/images` tem um campo `prompt` só — sem papel `system`. Com
		// `rawPrompt` isso não muda nada (não havia system mesmo, e o corpo sai
		// idêntico ao que os Prompts Mágicos já mandam hoje). Sem `rawPrompt`, o
		// system precisa ser DOBRADO aqui, senão a aderência (e o `style_system`
		// do estilo escolhido no Ateliê) sumiria ao trocar de rota.
		const promptUnificado = opts?.rawPrompt
			? text
			: [
					buildImageSystemPrompt(opts?.systemPromptOverride),
					refs.length > 0 ? REFS_LEAD_UNIFIED : null,
					text,
				]
					.filter(Boolean)
					.join('\n\n');
		decoded = await generateViaUnifiedImagesApi({
			model,
			prompt: promptUnificado,
			refs,
			signal: combined,
			// biome-ignore lint/style/noNonNullAssertion: useUnifiedImagesApi já checou modelEntry
			entry: modelEntry!,
			outW,
			outH,
			quality: opts?.quality,
			atribuicao: opts?.atribuicao,
		});
	} else {
		// `rawPrompt`: sem intermediação — só a user message. ai-extra não passa a
		// flag e continua com o system prompt laser padrão.
		const useSystem = !opts?.rawPrompt;
		const systemPrompt = useSystem
			? buildImageSystemPrompt(opts?.systemPromptOverride)
			: null;

		// Refs PRIMEIRO, texto por último (com LEAD autoritativo) — o último
		// segmento multimodal domina a atenção, então o prompt do admin prevalece
		// sobre o estilo/composição das referências.
		// biome-ignore lint/suspicious/noExplicitAny: conteúdo multimodal OpenRouter
		const content: any[] = [];
		for (const ref of refs) {
			content.push({
				type: 'image_url',
				image_url: { url: `data:image/png;base64,${ref.toString('base64')}` },
			});
		}
		// O TEXT_LEAD fala "as imagens acima são referência" — só faz sentido quando
		// HÁ imagens. Sem refs (geração só-texto, ex.: Prompts Mágicos), mandar isso
		// é ruído confuso que pode empobrecer a composição → manda o prompt limpo.
		// `rawPrompt` pula o LEAD mesmo com refs — o prompt definido vai cru ao modelo.
		const userText =
			!opts?.rawPrompt && refs.length > 0 ? `${TEXT_LEAD}${text}` : text;
		content.push({ type: 'text', text: userText });
		const body = {
			model,
			// temperature omitido: Gemini image preview não documenta suporte a
			// temperature; passar params desconhecidos pode 400. O system prompt
			// + a reordenação (texto por último) são os levers de aderência.
			messages: [
				...(useSystem
					? [{ role: 'system' as const, content: systemPrompt }]
					: []),
				{ role: 'user' as const, content },
			],
			modalities: ['image', 'text'],
			...usuarioOpenRouter(opts?.atribuicao?.tenantId),
		};

		if (process.env.DEBUG_IMAGE_GEN) {
			// Não loga o prompt cheio (IP do admin); só metadados pra debugar
			// "não seguiu o prompt" sem vazar curadoria.
			console.debug('[image-gen] calling OpenRouter', {
				model,
				promptLen: text.length,
				refs: refs.length,
				hasSystem: useSystem,
				rawPrompt: !!opts?.rawPrompt,
				modelOverride: !!opts?.model,
				systemOverride:
					!!opts?.systemPromptOverride &&
					opts.systemPromptOverride.trim().length > 0,
			});
		}

		let result: string | null = null;
		try {
			const completion = await openrouter.chat.completions.create(
				// biome-ignore lint/suspicious/noExplicitAny: body multimodal + modalities fora do tipo do SDK
				body as any,
				{
					signal: combined,
					headers: {
						'HTTP-Referer':
							process.env.NEXT_PUBLIC_SITE_URL || 'http://localhost:3000',
						'X-Title': tituloOpenRouter(
							opts?.atribuicao?.toolKey,
							'Prompts Mágicos',
						),
					},
				},
			);
			// OpenRouter pode responder HTTP 200 com `{ error }` e SEM `choices`
			// (ex.: "Provider returned an empty response", refusa de moderação,
			// modelo indisponível). Tratar como erro LIMPO — sem isso, `choices[0]`
			// quebra com "Cannot read properties of undefined (reading '0')".
			const errBody = (
				completion as unknown as { error?: { message?: string } }
			).error;
			if (errBody) {
				throw new ToolEngineError(
					502,
					`O modelo não gerou imagem: ${errBody.message ?? 'provedor retornou erro'}. Tente outro modelo ou ajuste o tema.`,
				);
			}
			const message = completion.choices?.[0]?.message as
				| GeminiImageMessage
				| undefined;

			// 0. campo images (Gemini via OpenRouter)
			if (message?.images && message.images.length > 0) {
				const imageData = message.images[0];
				if (imageData.image_url && typeof imageData.image_url === 'object') {
					result = (imageData.image_url as { url: string }).url;
				} else if (typeof imageData.image_url === 'string') {
					result = imageData.image_url;
				}
			}
			// 1. fallback: markdown / URL no content
			if (!result && message?.content) {
				const md = message.content.match(/!\[.*?\]\((https?:\/\/[^)]+)\)/);
				if (md?.[1]) result = await downloadAsDataUrl(md[1], combined);
				if (!result) {
					const url = message.content.match(
						/(https?:\/\/[^\s"'<>]+\.(?:png|jpg|jpeg|gif|webp))/i,
					);
					if (url?.[1]) result = await downloadAsDataUrl(url[1], combined);
				}
			}
			if (!result) {
				const hint = message?.content
					? ` (${message.content.slice(0, 160)})`
					: '';
				throw new ToolEngineError(
					502,
					`O modelo não gerou imagem${hint}. Ajuste o tema.`,
				);
			}
		} catch (err: unknown) {
			if (err instanceof ToolEngineError) throw err;
			const e = err as {
				status?: number;
				code?: number;
				name?: string;
				message?: string;
			};
			if (e?.name === 'TimeoutError' || e?.name === 'AbortError') {
				throw new ToolEngineError(504, 'Tempo esgotado na geração da imagem.');
			}
			if (e?.status === 429 || e?.code === 429) {
				throw new ToolEngineError(
					429,
					'Limite de requisições. Tente em alguns segundos.',
				);
			}
			throw new ToolEngineError(
				502,
				`Erro na geração de imagem (${e?.status ?? '?'}): ${e?.message ?? 'falha'}`,
			);
		}

		// `result` é data URL, http (baixa) ou base64 puro → normaliza pra PNG.
		if (result.startsWith('data:')) {
			const m = result.match(/^data:[^;]+;base64,(.+)$/);
			decoded = Buffer.from(m ? m[1] : '', 'base64');
		} else if (result.startsWith('http')) {
			const dataUrl = await downloadAsDataUrl(result, combined);
			const m = dataUrl.match(/^data:[^;]+;base64,(.+)$/);
			decoded = Buffer.from(m ? m[1] : '', 'base64');
		} else {
			decoded = Buffer.from(result, 'base64');
		}
		if (decoded.byteLength === 0) {
			throw new ToolEngineError(502, 'Imagem gerada vazia.');
		}
		if (decoded.byteLength > MAX_OUTPUT_BYTES) {
			throw new ToolEngineError(502, 'Imagem gerada grande demais.');
		}
	}

	// Observabilidade (sem mudar comportamento): se a saída nativa do modelo
	// já vem MUITO diferente do alvo, o resize abaixo vai cortar/distorcer uma
	// fração grande da imagem — provavelmente o modelo ignorou o aspect_ratio
	// real (useUnifiedImagesApi) ou o sufixo de texto (`/chat/completions`).
	// Log, não exceção: a imagem ainda sai no tamanho exato pedido, só pode
	// ter perdido mais conteúdo nas bordas do que o esperado.
	if (outW && outH) {
		const meta = await sharp(decoded).metadata();
		if (meta.width && meta.height) {
			const deviation = Math.abs(
				Math.log(meta.width / meta.height) - Math.log(outW / outH),
			);
			if (deviation > 0.35) {
				console.warn(
					'[image-gen] saída nativa muito diferente do alvo — corte/distorção acima do normal',
					{
						model,
						useUnifiedImagesApi,
						nativeW: meta.width,
						nativeH: meta.height,
						outW,
						outH,
						deviation: Number(deviation.toFixed(3)),
						// Quanto do que o modelo desenhou o `cover` joga fora. É ESTE o
						// número que dói (43,75% = a alça da caneca amputada), e ele não
						// sai de cabeça a partir do `deviation`.
						pctDescartado: pctDescartadoNoCover(
							meta.width,
							meta.height,
							outW,
							outH,
						),
						// Separa as duas causas possíveis, que pedem ações opostas:
						// `true`  = o modelo TINHA `aspect_ratio` e ignorou (ou a chamada
						//           não foi pela `/v1/images`) → investigar a rota;
						// `false` = GPT sem `size` livre (gpt-5-image e o mini), que só
						//           tem 3 tamanhos fixos → o corte é o preço conhecido.
						temControleDeFormato:
							!!modelEntry?.apiAspectRatios?.length || !!modelEntry?.apiSize,
					},
				);
			}
		}
	}

	// Redimensiona pro tamanho EXATO pedido (gravação a laser precisa ser exata).
	// `fit: 'cover'` dá W×H exato cortando o excedente (centralizado) em vez de
	// esticar — o modelo nem sempre respeita a proporção pedida no prompt, e
	// `fill` distorcia a imagem inteira nesse caso (fix já em dev, `45fc330`).
	// `opts?.fit` continua como escape hatch caso algum caller precise de outro
	// modo, mas o default seguro agora é `cover`. Com `useUnifiedImagesApi` o
	// modelo já recebe `aspect_ratio` real (ou, na falta dele, o sufixo de
	// texto), então `cover` normalmente só apara uma sobra pequena — não mais
	// corrige um quadrado bruto contra um alvo bem diferente.
	let sharpPipe = sharp(decoded);
	if (outW && outH) {
		sharpPipe = sharpPipe.resize(outW, outH, {
			fit: opts?.fit ?? 'cover',
			position: 'centre',
		});
	}
	const png = await sharpPipe.png().toBuffer();
	const pngBase64 = `data:image/png;base64,${png.toString('base64')}`;
	return { png, pngBase64 };
}

/** Lado maior da entrega das edições simples: a faixa `1K`. */
const LADO_EDICAO_LEVE = 1024;

/**
 * EDIÇÃO SIMPLES DE FOTO (remover fundo, colorir, restaurar), no modelo que
 * ganhou o A/B daquela edição (`EDIT_IMAGE_MODELS`).
 *
 * Vai pelo `/v1/images` com TAMANHO EXPLÍCITO: a proporção da foto do aluno,
 * com o lado maior em 1024 px. Assim o `aspect_ratio` e a faixa `1K` viajam
 * como parâmetro e a saída não sai quadrada nem cortada. Antes estas edições
 * iam ao Pro pelo `/chat/completions`, sem tamanho nenhum, e voltavam em
 * ~1024×1024 por ~US$ 0,137 — o tamanho de entrega é o mesmo de antes.
 *
 * `rawPrompt` = o prompt vai cru (sem o system de aderência do gerador), para
 * quem já manda o prompt completo, como o editor.
 */
export async function editarImagemLeve(
	prompt: string,
	image: Buffer,
	edicao: EdicaoDeFoto,
	opts?: {
		signal?: AbortSignal;
		rawPrompt?: boolean;
		atribuicao?: AtribuicaoOpenRouter;
	},
): Promise<GenImageResult> {
	let width: number | undefined;
	let height: number | undefined;
	try {
		const meta = await sharp(image).metadata();
		if (meta.width && meta.height) {
			const escala = LADO_EDICAO_LEVE / Math.max(meta.width, meta.height);
			width = Math.max(64, Math.round(meta.width * escala));
			height = Math.max(64, Math.round(meta.height * escala));
		}
	} catch {
		// Sem metadata, o provedor decide o formato — a edição ainda sai.
	}
	return generateToolImage(prompt, [image], opts?.signal, {
		model: EDIT_IMAGE_MODELS[edicao],
		formatoReal: true,
		rawPrompt: opts?.rawPrompt,
		width,
		height,
		fit: 'cover',
		atribuicao: opts?.atribuicao,
	});
}
