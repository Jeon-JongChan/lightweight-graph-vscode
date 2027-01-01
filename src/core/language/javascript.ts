import { Language, Relation, SymbolInfo } from '../../common/types';
import { AstLanguageAnalyzer, LanguageAnalyzer } from './base';
import { NodeDeclaration, arrowFunctionName, BUILTIN_TYPE_NAMES, EXTERNAL_RECEIVER_ROOTS, extractCleanType, findLexicalBinding, lookupReceiverType, nodeRange, resolveImportPath, visitAst } from '../declarations';
/** JS 계열의 선언·스코프·객체 수신자·모듈과 호출을 해석한다. */
export class JavascriptAnalyzer extends AstLanguageAnalyzer {
    public readonly importExtensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.ets', '.vue', '.svelte', '.astro', '.ejs'];
    protected readonly typeReferences: boolean = false;
    protected readonly defaultAssignmentParameters: boolean = true;
    /** 파생 TypeScript 전략도 같은 런타임 문법 규칙을 공유한다. */
    constructor(language: Language = 'javascript') { super(language, 'script'); }
    /** JS 선언과 이름 있는 화살표 함수·모듈 변수를 분류한다. */
    public getDeclaration(node: any): NodeDeclaration | null {
        const isDefault = node.parent?.type === 'export_statement' && node.parent.children.some((child: any) => child.type === 'default');
        const exports = isDefault ? { exportNames: ['default'] } : {};
        const name = node.childForFieldName('name')?.text || (isDefault ? 'default' : '');
        if (node.type === 'class_declaration' || node.type === 'class' && isDefault)
            return { name, kind: 'class', ...exports };
        if (node.type === 'function_declaration' || node.type === 'generator_function_declaration')
            return { name, kind: 'function', ...exports };
        if (node.type === 'method_definition')
            return { name, kind: 'method' };
        if (['arrow_function', 'function_expression', 'generator_function'].includes(node.type))
            return { name: arrowFunctionName(node) || (isDefault ? 'default' : ''), kind: ['public_field_definition', 'field_definition'].includes(node.parent?.type) ? 'method' : 'function', ...exports };
        if (node.type === 'variable_declarator') {
            const value = node.childForFieldName('value');
            if (value && !['arrow_function', 'function_expression', 'generator_function'].includes(value.type) && /^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u.test(name) && !this.isInsideFunctionLike(node))
                return { name, kind: 'variable' };
        }
        return null;
    }
    /** 로컬 export 절과 default 식의 별칭을 실제 최상위 선언에 붙인다. */
    public extractSymbols(tree: any, filePath: string): SymbolInfo[] {
        const symbols = super.extractSymbols(tree, filePath);
        visitAst(tree.rootNode, node => {
            if (node.type !== 'export_statement' || node.childForFieldName('source')) return;
            const value = node.childForFieldName('value');
            const aliases = node.descendantsOfType('export_specifier').map((specifier: any) =>
                [specifier.childForFieldName('name')?.text, (specifier.childForFieldName('alias') ?? specifier.childForFieldName('name'))?.text]);
            if (value?.type === 'identifier' && node.children.some((child: any) => child.type === 'default')) aliases.push([value.text, 'default']);
            for (const [original, exported] of aliases) {
                const symbol = symbols.find(candidate => candidate.id === `${filePath}::${original}`);
                if (symbol && exported) symbol.exportNames = [...new Set([...(symbol.exportNames || []), exported])];
            }
        });
        return symbols;
    }
    /** 클래스·함수·메서드·화살표 함수만 렉시컬 범위를 구성한다. */
    protected scopeName(node: any): string {
        if (['class_declaration', 'class', 'function_declaration', 'generator_function_declaration', 'method_definition'].includes(node.type))
            return this.getDeclaration(node)?.name || '';
        return ['arrow_function', 'function_expression', 'generator_function'].includes(node.type) ? this.getDeclaration(node)?.name || '' : '';
    }
    /** 함수 내부 지역 변수를 모듈 심볼로 잘못 추출하지 않는다. */
    private isInsideFunctionLike(node: any): boolean {
        let current = node.parent;
        while (current) {
            if (current.type === 'function_declaration' ||
                current.type === 'method_definition' ||
                current.type === 'arrow_function' ||
                current.type === 'function_expression' ||
                current.type === 'generator_function_declaration' ||
                current.type === 'generator_function') {
                return true;
            }
            current = current.parent;
        }
        return false;
    }
    /** 필드·생성자 주입·new 할당과 매개변수의 가림을 수집한다. */
    protected collectReceiverTypes(node: any, receiverTypes: Map<string, string>): void {
        const scope = this.getScope(node) || 'global';
        const ownerClass = scope.split('::')[0] || 'global';
        if (node.type === 'namespace_import') {
            const name = node.namedChildren.find((child: any) => child.type === 'identifier')?.text;
            if (name)
                receiverTypes.set(`${scope}::${name}`, `namespace::${name}`);
        }
        if (node.type === 'public_field_definition' || node.type === 'field_definition' || node.type === 'property_signature') {
            const fieldName = (node.childForFieldName('name') ?? node.childForFieldName('property'))?.text?.trim();
            const typeNode = node.childForFieldName('type');
            const valNode = node.childForFieldName('value');
            let resolvedType = extractCleanType(typeNode?.text);
            if (!resolvedType && valNode?.type === 'new_expression') {
                resolvedType = extractCleanType(valNode.childForFieldName('constructor')?.text);
            }
            if (fieldName && resolvedType) {
                receiverTypes.set(`${ownerClass}::${fieldName}`, resolvedType);
            }
        }
        else if (node.type === 'required_parameter' || node.type === 'optional_parameter') {
            const paramName = (node.childForFieldName('pattern') ?? node.childForFieldName('name'))?.text?.replace(/^[a-z]+\s+/, '').trim();
            const resolvedType = extractCleanType(node.childForFieldName('type')?.text);
            if (paramName) {
                receiverTypes.set(`${scope}::${paramName}`, resolvedType || 'member');
                if (scope.endsWith('::constructor') && node.children.some((child: any) => ['accessibility_modifier', 'readonly'].includes(child.type))) {
                    receiverTypes.set(`${ownerClass}::${paramName}`, resolvedType || 'member');
                }
            }
        }
        else if (node.type === 'variable_declarator') {
            const varName = node.childForFieldName('name')?.text?.trim();
            const typeNode = node.childForFieldName('type');
            const valNode = node.childForFieldName('value');
            let resolvedType = extractCleanType(typeNode?.text);
            if (!resolvedType && valNode?.type === 'new_expression') {
                resolvedType = extractCleanType(valNode.childForFieldName('constructor')?.text);
            }
            if (varName) {
                const isConstAlias = node.parent?.type === 'lexical_declaration' &&
                    node.parent.child(0)?.text === 'const' &&
                    !typeNode &&
                    valNode?.type === 'identifier' &&
                    varName !== valNode.text;
                receiverTypes.set(`${scope}::${varName}`, isConstAlias ? `alias::${valNode.text}` : (resolvedType || 'member'));
            }
        }
        else if (node.type === 'assignment_expression') {
            const leftText = node.childForFieldName('left')?.text?.trim() || '';
            const rightNode = node.childForFieldName('right');
            if (leftText.startsWith('this.') && rightNode?.type === 'new_expression') {
                const fieldName = leftText.slice(5).trim();
                const resolvedType = extractCleanType(rightNode.childForFieldName('constructor')?.text);
                if (fieldName && resolvedType) {
                    receiverTypes.set(`${ownerClass}::${fieldName}`, resolvedType);
                }
            }
        }
        if (this.defaultAssignmentParameters && node.type === 'assignment_pattern' && node.parent?.type === 'formal_parameters') {
            const name = node.childForFieldName('left')?.text;
            if (name)
                receiverTypes.set(`${scope}::${name}`, 'member');
        }
    }
    /** 이름 있는 임포트와 네임스페이스 별칭을 보존한다. */
    private importBindings(node: any): Record<string, string> {
        const bindings: Record<string, string> = Object.create(null);
        if (node.type === 'import_statement') {
            const clause = node.namedChildren.find((child: any) => child.type === 'import_clause');
            for (const specifier of clause?.descendantsOfType('import_specifier') || []) {
                const original = specifier.childForFieldName('name')?.text;
                const local = specifier.childForFieldName('alias')?.text || original;
                if (local && original)
                    bindings[local] = original;
            }
            const namespace = clause?.descendantsOfType('namespace_import')[0]?.namedChild(0)?.text;
            if (namespace)
                bindings[namespace] = '*';
            const defaultName = clause?.namedChildren.find((child: any) => child.type === 'identifier')?.text;
            if (defaultName) bindings[defaultName] = 'default';
        }
        return bindings;
    }
    /** 선언된 제네릭 타입 파라미터(`class Box<T>`, `function f<T>`)를 외부 타입 참조로 오인하지 않는다. */
    private isEnclosingTypeParameter(node: any, typeName: string): boolean {
        if (node.parent?.type === 'type_parameter') return true;
        let cur = node.parent;
        while (cur) {
            const typeParams = cur.childForFieldName?.('type_parameters');
            if (typeParams) {
                for (const param of typeParams.namedChildren || []) {
                    if (param.type !== 'type_parameter') continue;
                    const paramName = (param.childForFieldName('name') ?? param.namedChildren?.find((c: any) => c.type === 'type_identifier'))?.text;
                    if (paramName === typeName) return true;
                }
            }
            cur = cur.parent;
        }
        return false;
    }
    /** `const log = debug; log()` 같은 순수 로컬 const 별칭 체인을 섀도잉을 존중해 추적한다. */
    private resolveLocalAlias(scope: string, funcName: string, receiverTypes: Map<string, string>): { targetName: string; aliasScope?: string } {
        let currentName = funcName;
        let currentScope = scope;
        let aliasScope: string | undefined;
        const visited = new Set<string>([currentName]);
        for (let hop = 0; hop < 4; hop++) {
            let probe = currentScope;
            let boundValue: string | undefined;
            let boundAtScope: string | undefined;
            while (true) {
                const key = `${probe}::${currentName}`;
                if (receiverTypes.has(key)) {
                    boundValue = receiverTypes.get(key);
                    boundAtScope = probe;
                    break;
                }
                if (probe === 'global') break;
                probe = probe.includes('::') ? probe.slice(0, probe.lastIndexOf('::')) : 'global';
            }
            if (!boundValue?.startsWith('alias::')) break;
            const nextName = boundValue.slice('alias::'.length);
            if (!nextName || visited.has(nextName)) break;
            visited.add(nextName);
            currentName = nextName;
            currentScope = boundAtScope!;
            aliasScope = boundAtScope;
        }
        return { targetName: currentName, aliasScope };
    }
    /** JS 계열의 생성자·호출·모듈·상속 관계를 추출한다. */
    protected extractNodeRelations(node: any, filePath: string, receiverTypes: Map<string, string>): Relation[] {
        const relations: Relation[] = [];
        const range = nodeRange(node);
        if (node.type === 'new_expression') {
            const ctorNode = node.childForFieldName('constructor');
            if (ctorNode) {
                const rawText = ctorNode.text.replace(/<.*>$/, '').trim();
                const parts = rawText.split('.');
                if (parts.length > 1 && EXTERNAL_RECEIVER_ROOTS.has(parts[0])) {
                    return relations;
                }
                const ctorName = parts.pop() || '';
                if (ctorName && /^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u.test(ctorName)) {
                    const callerName = (this.getScope(node) || 'global');
                    relations.push({
                        id: `${filePath}::call::${callerName}->${ctorName}@${node.startIndex}`,
                        sourceId: `${filePath}::${callerName}`,
                        targetId: `unknown::${ctorName}`,
                        kind: 'call',
                        certainty: 'EXTRACTED',
                        range
                    });
                }
            }
        }
        else if (node.type === 'call_expression') {
            const funcNode = node.childForFieldName('function');
            if (funcNode) {
                let funcName = funcNode.text;
                let receiver: string | undefined;
                if (funcName === 'require') {
                    const argsNode = node.childForFieldName('arguments');
                    const argument = argsNode?.namedChild(0);
                    // 실행식이나 보간 문자열을 정적인 파일 의존성으로 확정하지 않는다.
                    if (argument?.type === 'string') {
                        const argText = argument.text.slice(1, -1);
                        const resolvedPath = resolveImportPath(filePath, argText);
                        const scope = this.getScope(node);
                        const owner = scope ? `${filePath}::${scope}` : filePath;
                        relations.push({
                            id: `${owner}::import::${resolvedPath}@${node.startIndex}`,
                            sourceId: owner,
                            targetId: resolvedPath,
                            kind: 'import',
                            certainty: 'EXTRACTED',
                            bindingScope: owner,
                            range
                        });
                        return relations;
                    }
                }
                const callerName = (this.getScope(node) || 'global');
                if (funcNode.type === 'member_expression') {
                    const objectNode = funcNode.childForFieldName('object');
                    const objText = objectNode?.text || '';
                    const propNode = funcNode.childForFieldName('property');
                    const rootObj = objText.split('.')[0].trim();
                    if (EXTERNAL_RECEIVER_ROOTS.has(rootObj) && !findLexicalBinding(callerName, rootObj, receiverTypes)) {
                        return relations;
                    }
                    if (propNode) {
                        funcName = propNode.text;
                    }
                    const objParts = objText.replace(/^this\./, '').split('.');
                    const lastReceiver = objParts[objParts.length - 1]?.trim();
                    const rawRec = objText === 'this' ? 'this' : (/^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u.test(lastReceiver) ? lastReceiver : 'member');
                    // new Store().get()도 필드·파라미터와 동일한 생성자 타입 증거를 사용한다.
                    receiver = objectNode?.type === 'new_expression'
                        ? objectNode.childForFieldName('constructor')?.text?.replace(/<.*>$/, '').trim()
                        : lookupReceiverType(callerName, rawRec, receiverTypes, objText.startsWith('this.'));
                }
                // 멤버 이름만으로 내장 함수를 판별하면 사용자 정의 get/set/resolve 호출도 사라진다.
                if (/^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u.test(funcName)) {
                    let resolvedName = funcName;
                    let shadowScope = !receiver ? findLexicalBinding(callerName, funcName, receiverTypes) : undefined;
                    if (!receiver) {
                        const aliased = this.resolveLocalAlias(callerName, funcName, receiverTypes);
                        if (aliased.targetName !== funcName && aliased.aliasScope) {
                            resolvedName = aliased.targetName;
                            const outerScope = aliased.aliasScope.includes('::')
                                ? aliased.aliasScope.slice(0, aliased.aliasScope.lastIndexOf('::'))
                                : 'global';
                            shadowScope = aliased.aliasScope === 'global'
                                ? undefined
                                : findLexicalBinding(outerScope, resolvedName, receiverTypes);
                        }
                    }
                    relations.push({
                        id: `${filePath}::call::${callerName}->${resolvedName}@${node.startIndex}`,
                        sourceId: `${filePath}::${callerName}`,
                        targetId: `unknown::${resolvedName}`,
                        kind: 'call',
                        certainty: 'EXTRACTED',
                        ...(receiver ? { receiver } : {}),
                        ...(shadowScope ? { lexicalBinding: shadowScope === 'global' ? filePath : `${filePath}::${shadowScope}` } : {}),
                        range
                    });
                }
            }
        }
        else if (node.type === 'import_statement' || node.type === 'export_statement') {
            const sourceNode = node.childForFieldName('source');
            if (sourceNode) {
                const importPath = sourceNode.text.replace(/['"`]/g, '');
                const resolvedPath = resolveImportPath(filePath, importPath);
                const reexports: Record<string, string> = Object.create(null);
                if (node.type === 'export_statement') {
                    for (const specifier of node.descendantsOfType('export_specifier')) {
                        const original = specifier.childForFieldName('name')?.text;
                        const exported = specifier.childForFieldName('alias')?.text || original;
                        if (original && exported) reexports[exported] = original;
                    }
                    if (node.children.some((child: any) => child.type === '*')) reexports['*'] = '*';
                }
                relations.push({
                    id: `${filePath}::import::${resolvedPath}@${node.startIndex}`,
                    sourceId: filePath,
                    targetId: resolvedPath,
                    kind: 'import',
                    certainty: 'EXTRACTED',
                    bindings: this.importBindings(node),
                    ...(node.type === 'export_statement' ? { reexports } : {}),
                    bindingScope: filePath,
                    range
                });
            }
        }
        else if (node.type === 'class_declaration' || node.type === 'interface_declaration') {
            const className = node.childForFieldName('name')?.text || '';
            if (className) {
                const scope = (this.getScope(node) || 'global');
                const owner = scope !== 'global' ? `${scope}::${className}` : className;
                for (const child of node.namedChildren || []) {
                    if (child.type === 'class_heritage') {
                        for (const clause of child.namedChildren || []) {
                            if (clause.type === 'extends_clause' || clause.type === 'implements_clause') {
                                const kind = clause.type === 'implements_clause' ? 'implement' : 'inherit';
                                for (const target of clause.namedChildren || []) {
                                    const targetName = target.text.replace(/<.*>$/, '').split('.').pop()?.trim();
                                    if (targetName) {
                                        relations.push({
                                            id: `${filePath}::${owner}::${kind}::${targetName}`,
                                            sourceId: `${filePath}::${owner}`,
                                            targetId: `unknown::${targetName}`,
                                            kind,
                                            certainty: 'EXTRACTED',
                                            range
                                        });
                                    }
                                }
                            }
                            else {
                                const targetName = clause.text.replace(/<.*>$/, '').split('.').pop()?.trim();
                                if (targetName) {
                                    relations.push({
                                        id: `${filePath}::${owner}::inherit::${targetName}`,
                                        sourceId: `${filePath}::${owner}`,
                                        targetId: `unknown::${targetName}`,
                                        kind: 'inherit',
                                        certainty: 'EXTRACTED',
                                        range
                                    });
                                }
                            }
                        }
                    }
                    else if (child.type === 'extends_type_clause' || child.type === 'extends_clause') {
                        for (const target of child.namedChildren || []) {
                            const targetName = target.text.replace(/<.*>$/, '').split('.').pop()?.trim();
                            if (targetName) {
                                relations.push({
                                    id: `${filePath}::${owner}::inherit::${targetName}`,
                                    sourceId: `${filePath}::${owner}`,
                                    targetId: `unknown::${targetName}`,
                                    kind: 'inherit',
                                    certainty: 'EXTRACTED',
                                    range
                                });
                            }
                        }
                    }
                }
            }
        }
        else if (this.typeReferences && node.type === 'type_identifier') {
            const typeName = node.text.trim();
            const parentType = node.parent?.type || '';
            if (!BUILTIN_TYPE_NAMES.has(typeName) &&
                !['class_declaration', 'interface_declaration', 'type_alias_declaration', 'extends_clause', 'implements_clause', 'extends_type_clause', 'class_heritage', 'type_parameter'].includes(parentType) &&
                !this.isEnclosingTypeParameter(node, typeName)) {
                const callerName = (this.getScope(node) || 'global');
                const callerShort = callerName.split('::').pop();
                if (callerName !== 'global' && callerShort !== typeName) {
                    relations.push({
                        id: `${filePath}::ref::${callerName}->${typeName}`,
                        sourceId: `${filePath}::${callerName}`,
                        targetId: `unknown::${typeName}`,
                        kind: 'reference',
                        certainty: 'EXTRACTED',
                        range
                    });
                }
            }
        }
        return relations;
    }
}
/** JavaScript의 실제 분석 전략을 생성한다. */
export function createAnalyzer(): LanguageAnalyzer { return new JavascriptAnalyzer(); }
