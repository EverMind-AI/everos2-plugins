"""Compatibility imports for the original agent_memory.py entry point."""

from pathlib import Path

# Also support the legacy runpy / script entry point outside a plugin package.
if not __package__:
    from runpy import run_path

    _bootstrap = Path(__file__).resolve().parent / "compat" / "standalone.py"
    __package__ = run_path(str(_bootstrap))["PACKAGE"]

from .adapters.services.privacy import _INVITE_CODE_RE as _INVITE_CODE_RE
from .adapters.services.privacy import _pack_history as _pack_history
from .adapters.services.privacy import _query_text as _query_text
from .adapters.services.privacy import build_agent_query as build_agent_query
from .core.memory.ledger import _AGENT_ROUTE_TYPES as _AGENT_ROUTE_TYPES
from .core.memory.ledger import _AGENT_TYPE_SET as _AGENT_TYPE_SET
from .core.memory.ledger import AGENT_MEMORY_TYPES as AGENT_MEMORY_TYPES
from .core.memory.ledger import AgentLedger as AgentLedger
from .core.memory.ledger import is_agent_memory_item as is_agent_memory_item
from .core.memory.ledger import ledger_key as ledger_key
from .core.memory.ledger import review_notice as review_notice
from .core.memory.query import _NOISE_TAGS as _NOISE_TAGS
from .core.memory.query import _PAIRED_NOISE as _PAIRED_NOISE
from .core.memory.query import _STRAY_NOISE as _STRAY_NOISE
from .core.memory.query import AGENT_QUERY_MAX_CHARS as AGENT_QUERY_MAX_CHARS
from .core.memory.query import HISTORY_MAX_CHARS as HISTORY_MAX_CHARS
from .core.memory.query import HISTORY_MAX_TOKENS as HISTORY_MAX_TOKENS
from .core.memory.query import _cut_json_head as _cut_json_head
from .core.memory.query import _cut_json_tail as _cut_json_tail
from .core.memory.query import _json_inner_len as _json_inner_len
from .core.memory.render import _CJK_RE as _CJK_RE
from .core.memory.render import _HISTORICAL_PREFIX_RE as _HISTORICAL_PREFIX_RE
from .core.memory.render import _MONTHS as _MONTHS
from .core.memory.render import _TRAILING_PUNCT as _TRAILING_PUNCT
from .core.memory.render import _XML_ENTITY_RE as _XML_ENTITY_RE
from .core.memory.render import BLOCK_MAX_TOKENS as BLOCK_MAX_TOKENS
from .core.memory.render import SAID_MAX_TOKENS as SAID_MAX_TOKENS
from .core.memory.render import _clean_item_text as _clean_item_text
from .core.memory.render import _clip_escaped_to_tokens as _clip_escaped_to_tokens
from .core.memory.render import _format_day as _format_day
from .core.memory.render import _group_heading as _group_heading
from .core.memory.render import _item_mark as _item_mark
from .core.memory.render import _open_tag as _open_tag
from .core.memory.render import _split_name_desc as _split_name_desc
from .core.memory.render import _words as _words
from .core.memory.render import decode_xml_entities_once as decode_xml_entities_once
from .core.memory.render import escape_raw_xml_text as escape_raw_xml_text
from .core.memory.render import escape_xml_attr as escape_xml_attr
from .core.memory.render import escape_xml_text as escape_xml_text
from .core.memory.render import render_agent_memory as render_agent_memory
from .core.memory.render import resolve_lang as resolve_lang
from .core.memory.tokens import _BMP_COSTS as _BMP_COSTS
from .core.memory.tokens import _COMMON_PAIRS as _COMMON_PAIRS
from .core.memory.tokens import _TOKEN_RE as _TOKEN_RE
from .core.memory.tokens import _estimate_history_tokens as _estimate_history_tokens
from .core.memory.tokens import _word_units as _word_units
from .core.memory.tokens import estimate_tokens as estimate_tokens

__all__ = [
    "AGENT_MEMORY_TYPES",
    "AGENT_QUERY_MAX_CHARS",
    "HISTORY_MAX_CHARS",
    "HISTORY_MAX_TOKENS",
    "BLOCK_MAX_TOKENS",
    "SAID_MAX_TOKENS",
    "AgentLedger",
    "resolve_lang",
    "estimate_tokens",
    "decode_xml_entities_once",
    "escape_raw_xml_text",
    "escape_xml_text",
    "escape_xml_attr",
    "build_agent_query",
    "is_agent_memory_item",
    "review_notice",
    "ledger_key",
    "render_agent_memory",
]
