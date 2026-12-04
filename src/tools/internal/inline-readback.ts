const DYNAMIC_REF = /(<span\b(?=[^>]*\sdata-type="block-ref")(?=[^>]*\sdata-subtype="d")(?=[^>]*\sdata-id="\d{14}-[a-z0-9]{7}")[^>]*>)([^<>]*)(<\/span>)/gu;
const TYPOGRAPHICAL_INLINE = /( ?)(<span\b(?=[^>]*\sdata-type="(?:inline-math|strong)")[^>]*>[^<>]*<\/span>)( ?)/gu;
const HAN_BOUNDARY = /\p{Script=Han}|[，。！？；：、（）《》【】]/u;

export function hasDynamicReadbackRefs(html: string): boolean {
    return !html.matchAll(DYNAMIC_REF).next().done;
}

function canonicalizeInline(html: string) {
    const anchors: string[] = [];
    const spacing: string[] = [];
    const body = html.replace(DYNAMIC_REF, (_raw, opening: string, anchor: string, closing: string) => {
        anchors.push(anchor);
        return opening + closing;
    }).replace(TYPOGRAPHICAL_INLINE, (raw, before: string, span: string, after: string, offset: number, source: string) => {
        // 只容忍行内公式或粗体和中文之间增减一个半角空格，公式本身及英文分词仍按原样核对。
        const left = HAN_BOUNDARY.test(source[offset - 1] ?? '') ? '' : before;
        const right = HAN_BOUNDARY.test(source[offset + raw.length] ?? '') ? '' : after;
        spacing.push(`${before.length - left.length}${after.length - right.length}`);
        return left + span + right;
    });
    return { body, anchors, spacing };
}

/** 返回空数组表示精确相等，undefined 表示存在实际差异。 */
export function compareInlineReadback(actual: string | undefined, expected: string): string[] | undefined {
    if (actual === expected) return [];
    if (actual === undefined) return;
    const left = canonicalizeInline(actual);
    const right = canonicalizeInline(expected);
    if (left.body !== right.body) return;
    return [
        ...(left.anchors.some((anchor, index) => anchor !== right.anchors[index]) ? ['dynamic-reference-anchor'] : []),
        ...(left.spacing.some((spaces, index) => spaces !== right.spacing[index]) ? ['inline-cjk-spacing'] : []),
    ];
}
