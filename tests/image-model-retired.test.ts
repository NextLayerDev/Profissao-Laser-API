import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveImageModel } from '../src/lib/image-gen.js';
import {
	findImageModel,
	getDefaultImageModelId,
} from '../src/lib/image-models-catalog.js';

const RETIRED = 'google/gemini-3-pro-image-preview';
const STABLE = 'google/gemini-3-pro-image';

describe('modelo de imagem aposentado pelo provedor', () => {
	afterEach(() => vi.unstubAllEnvs());

	it('sai do catálogo e o padrão passa a ser o estável', () => {
		expect(findImageModel(RETIRED)).toBeUndefined();
		expect(getDefaultImageModelId()).toBe(STABLE);
	});

	it('o id antigo salvo na tool ou no env vira o estável', () => {
		expect(resolveImageModel(RETIRED)).toBe(STABLE);
		vi.stubEnv('OPENROUTER_IMAGE_MODEL', RETIRED);
		expect(resolveImageModel()).toBe(STABLE);
	});

	it('os demais modelos passam intactos', () => {
		expect(resolveImageModel('openai/gpt-5-image')).toBe('openai/gpt-5-image');
	});
});
