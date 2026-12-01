import type { BlockAction } from '../../core/config';
import { BLOCK_ACTION_HINTS, BLOCK_GUIDANCE } from '../../core/help';
import {
    BlockActionSchema,
    BlockAppendSchema,
    BlockBatchKramdownSchema,
    BlockBreadcrumbSchema,
    BlockDocsInfoSchema,
    BlockDomSchema,
    BlockGetAttrsSchema,
    BlockGetChildrenSchema,
    BlockGetKramdownSchema,
    BlockInfoSchema,
    BlockInsertSchema,
    BlockMoveSchema,
    BlockPatchTableSchema,
    BlockPrependSchema,
    BlockReplaceSchema,
    BlockSetAttrsSchema,
    BlockTransferReferencesSchema,
    BlockUpdateSchema,
} from '../../core/types';
import { defineTool } from '../internal/define-tool';
import { createZodActionVariant, type ActionVariant } from '../internal/shared';
import { BLOCK_ACTION_HANDLERS } from './handlers';

export const BLOCK_TOOL_NAME = 'block';

export const BLOCK_VARIANTS: ActionVariant<BlockAction>[] = [
    createZodActionVariant('insert', BlockInsertSchema, 'Insert one or more blocks at the specified position.'),
    createZodActionVariant('prepend', BlockPrependSchema, 'Insert a block at the beginning of a parent.'),
    createZodActionVariant('append', BlockAppendSchema, 'Insert a block at the end of a parent.'),
    createZodActionVariant('update', BlockUpdateSchema, 'Update one or more blocks.'),
    createZodActionVariant('replace', BlockReplaceSchema, 'Apply exact old/new text replacement edits inside one block body and patch the original DOM.'),
    createZodActionVariant('patch_table', BlockPatchTableSchema, '局部更新普通表格的单元格或追加数据行。'),
    createZodActionVariant('move', BlockMoveSchema, 'Move a block to a new position.'),
    createZodActionVariant('get_kramdown', BlockGetKramdownSchema, 'Get block content in kramdown format.'),
    createZodActionVariant('batch_kramdown', BlockBatchKramdownSchema, 'Get kramdown content for up to 20 blocks while preserving input order and per-item errors.'),
    createZodActionVariant('get_children', BlockGetChildrenSchema, 'Get child blocks of a parent with pagination support.'),
    createZodActionVariant('transfer_references', BlockTransferReferencesSchema, 'Transfer block references from one block to another.'),
    createZodActionVariant('set_attrs', BlockSetAttrsSchema, 'Set one block attributes with id + attrs, or atomically set up to 100 blocks with items.'),
    createZodActionVariant('get_attrs', BlockGetAttrsSchema, 'Get block attributes.'),
    createZodActionVariant('info', BlockInfoSchema, 'Get block position and root document metadata.'),
    createZodActionVariant('breadcrumb', BlockBreadcrumbSchema, 'Get the breadcrumb path for a block.'),
    createZodActionVariant('dom', BlockDomSchema, 'Get rendered DOM for a block.'),
    createZodActionVariant('docs_info', BlockDocsInfoSchema, 'Get document info for one or more documents.'),
];

const blockTool = defineTool<BlockAction>({
    name: 'block',
    description: '\ud83e\uddf1 Grouped block operations.',
    variants: BLOCK_VARIANTS,
    actionSchema: BlockActionSchema,
    aggregateOptions: {
        guidance: BLOCK_GUIDANCE,
        actionHints: BLOCK_ACTION_HINTS,
        propertyDescriptionOverrides: {
            parentID: 'Parent block or document ID. With prepend/append, a document ID targets the document head or tail; a block ID targets that block\'s child list.',
            previousID: 'Sibling block ID to position after. For block(action="move"), provide previousID, parentID, or both to describe the destination. Successful moves return a structured success object.',
        },
    },
    handlers: BLOCK_ACTION_HANDLERS,
});

export const listBlockTools = blockTool.listTools;
export const callBlockTool = blockTool.callTool;
