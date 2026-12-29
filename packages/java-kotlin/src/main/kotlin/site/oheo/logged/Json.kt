package site.oheo.logged

internal object Json {
    fun encode(value: Any?): String = buildString {
        appendValue(
            value,
            this,
            java.util.Collections.newSetFromMap(java.util.IdentityHashMap<Any, Boolean>())
        )
    }

    fun decode(text: String): Any? = Parser(text).parse()

    private fun appendValue(value: Any?, out: StringBuilder, ancestors: MutableSet<Any>) {
        when (value) {
            null -> out.append("null")
            is String -> appendString(value, out)
            is Char -> appendString(value.toString(), out)
            is Boolean -> out.append(value)
            is Number -> {
                val number = value.toDouble()
                require(number.isFinite()) { "JSON numbers must be finite." }
                out.append(value.toString())
            }
            is Map<*, *> -> {
                require(ancestors.add(value)) { "JSON values must not contain cycles." }
                out.append('{')
                var first = true
                for ((key, item) in value) {
                    require(key is String) { "JSON object keys must be strings." }
                    if (!first) out.append(',')
                    first = false
                    appendString(key, out)
                    out.append(':')
                    appendValue(item, out, ancestors)
                }
                out.append('}')
                ancestors.remove(value)
            }
            is Iterable<*> -> {
                require(ancestors.add(value)) { "JSON values must not contain cycles." }
                out.append('[')
                var first = true
                for (item in value) {
                    if (!first) out.append(',')
                    first = false
                    appendValue(item, out, ancestors)
                }
                out.append(']')
                ancestors.remove(value)
            }
            is Array<*> -> appendValue(value.asList(), out, ancestors)
            is IntArray -> appendValue(value.toList(), out, ancestors)
            is LongArray -> appendValue(value.toList(), out, ancestors)
            is DoubleArray -> appendValue(value.toList(), out, ancestors)
            else -> throw IllegalArgumentException("Unsupported JSON value type: ${value.javaClass.name}")
        }
    }

    private fun appendString(value: String, out: StringBuilder) {
        var index = 0
        while (index < value.length) {
            val char = value[index]
            if (Character.isHighSurrogate(char)) {
                require(index + 1 < value.length && Character.isLowSurrogate(value[index + 1])) {
                    "JSON strings must contain valid Unicode."
                }
                index++
            } else {
                require(!Character.isLowSurrogate(char)) { "JSON strings must contain valid Unicode." }
            }
            index++
        }
        out.append('"')
        for (char in value) {
            when (char) {
                '"' -> out.append("\\\"")
                '\\' -> out.append("\\\\")
                '\b' -> out.append("\\b")
                '\u000C' -> out.append("\\f")
                '\n' -> out.append("\\n")
                '\r' -> out.append("\\r")
                '\t' -> out.append("\\t")
                else -> if (char.code < 0x20) {
                    out.append("\\u%04x".format(char.code))
                } else {
                    out.append(char)
                }
            }
        }
        out.append('"')
    }

    private class Parser(private val input: String) {
        private var position = 0

        fun parse(): Any? {
            skipWhitespace()
            val result = readValue()
            skipWhitespace()
            require(position == input.length) { "Unexpected trailing JSON content." }
            return result
        }

        private fun readValue(): Any? {
            require(position < input.length) { "Unexpected end of JSON." }
            return when (input[position]) {
                '{' -> readObject()
                '[' -> readArray()
                '"' -> readString()
                't' -> readLiteral("true", true)
                'f' -> readLiteral("false", false)
                'n' -> readLiteral("null", null)
                '-', in '0'..'9' -> readNumber()
                else -> throw IllegalArgumentException("Invalid JSON at position $position.")
            }
        }

        private fun readObject(): Map<String, Any?> {
            position++
            skipWhitespace()
            val result = LinkedHashMap<String, Any?>()
            if (consume('}')) return result
            while (true) {
                require(position < input.length && input[position] == '"') { "Expected JSON object key." }
                val key = readString()
                skipWhitespace()
                require(consume(':')) { "Expected ':' after JSON object key." }
                skipWhitespace()
                result[key] = readValue()
                skipWhitespace()
                if (consume('}')) return result
                require(consume(',')) { "Expected ',' in JSON object." }
                skipWhitespace()
            }
        }

        private fun readArray(): List<Any?> {
            position++
            skipWhitespace()
            val result = ArrayList<Any?>()
            if (consume(']')) return result
            while (true) {
                result.add(readValue())
                skipWhitespace()
                if (consume(']')) return result
                require(consume(',')) { "Expected ',' in JSON array." }
                skipWhitespace()
            }
        }

        private fun readString(): String {
            require(consume('"')) { "Expected JSON string." }
            val result = StringBuilder()
            while (position < input.length) {
                val char = input[position++]
                when {
                    char == '"' -> return result.toString()
                    char == '\\' -> {
                        require(position < input.length) { "Incomplete JSON escape." }
                        when (val escaped = input[position++]) {
                            '"', '\\', '/' -> result.append(escaped)
                            'b' -> result.append('\b')
                            'f' -> result.append('\u000C')
                            'n' -> result.append('\n')
                            'r' -> result.append('\r')
                            't' -> result.append('\t')
                            'u' -> {
                                require(position + 4 <= input.length) { "Incomplete Unicode escape." }
                                val code = input.substring(position, position + 4).toIntOrNull(16)
                                    ?: throw IllegalArgumentException("Invalid Unicode escape.")
                                result.append(code.toChar())
                                position += 4
                            }
                            else -> throw IllegalArgumentException("Invalid JSON escape.")
                        }
                    }
                    char.code < 0x20 -> throw IllegalArgumentException("Unescaped control character in JSON string.")
                    else -> result.append(char)
                }
            }
            throw IllegalArgumentException("Unterminated JSON string.")
        }

        private fun readNumber(): Number {
            val start = position
            if (consume('-')) require(position < input.length) { "Incomplete JSON number." }
            if (consume('0')) {
                require(position >= input.length || input[position] !in '0'..'9') { "Invalid leading zero." }
            } else {
                require(position < input.length && input[position] in '1'..'9') { "Invalid JSON number." }
                while (position < input.length && input[position] in '0'..'9') position++
            }
            var decimal = false
            if (consume('.')) {
                decimal = true
                require(position < input.length && input[position] in '0'..'9') { "Invalid JSON fraction." }
                while (position < input.length && input[position] in '0'..'9') position++
            }
            if (position < input.length && input[position] in "eE") {
                decimal = true
                position++
                if (position < input.length && input[position] in "+-") position++
                require(position < input.length && input[position] in '0'..'9') { "Invalid JSON exponent." }
                while (position < input.length && input[position] in '0'..'9') position++
            }
            val raw = input.substring(start, position)
            return if (decimal) raw.toDouble() else raw.toLongOrNull() ?: raw.toDouble()
        }

        private fun <T> readLiteral(literal: String, value: T): T {
            require(input.startsWith(literal, position)) { "Invalid JSON literal." }
            position += literal.length
            return value
        }

        private fun skipWhitespace() {
            while (position < input.length && input[position] in " \t\r\n") position++
        }

        private fun consume(char: Char): Boolean {
            if (position < input.length && input[position] == char) {
                position++
                return true
            }
            return false
        }
    }
}
