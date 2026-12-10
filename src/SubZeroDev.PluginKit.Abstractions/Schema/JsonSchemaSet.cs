using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace SubZeroDev.PluginKit.Schema;

/// <summary>The schema itself cannot be used: an unknown keyword or format, a malformed keyword value, an unresolvable reference or a pattern that does not compile.</summary>
public sealed class JsonSchemaException : Exception
{
    public JsonSchemaException()
    {
    }

    public JsonSchemaException(string message)
        : base(message)
    {
    }

    public JsonSchemaException(string message, Exception innerException)
        : base(message, innerException)
    {
    }
}

public sealed record SchemaError(string InstancePath, string Message)
{
    public override string ToString() => $"{(InstancePath.Length == 0 ? "/" : InstancePath)}: {Message}";
}

public sealed record SchemaValidationResult(IReadOnlyList<SchemaError> Errors)
{
    public static SchemaValidationResult Valid { get; } = new([]);

    public bool IsValid => Errors.Count == 0;
}

/// <summary>
/// A fail-closed JSON Schema 2020-12 validator for the keyword set the contract uses and plugin
/// command schemas commonly need. A schema using a keyword or format it does not implement is refused
/// rather than partly applied, so a schema can never pass more than it says. Not supported:
/// <c>$anchor</c>, <c>$dynamicRef</c>, <c>unevaluated*</c>, <c>$vocabulary</c>, nested <c>$id</c>,
/// content keywords and every format except <c>date-time</c>.
/// </summary>
public sealed class JsonSchemaSet
{
    public const string Draft202012 = "https://json-schema.org/draft/2020-12/schema";

    private const int MaxDepth = 256;

    private static readonly TimeSpan PatternTimeout = TimeSpan.FromMilliseconds(500);

    private static readonly HashSet<string> Annotations = new(StringComparer.Ordinal)
    {
        "$schema", "$id", "$comment", "title", "description", "default", "examples", "deprecated", "readOnly", "writeOnly",
    };

    private static readonly HashSet<string> Assertions = new(StringComparer.Ordinal)
    {
        "$ref", "$defs", "type", "enum", "const", "properties", "required", "additionalProperties", "patternProperties",
        "propertyNames", "minProperties", "maxProperties", "dependentRequired", "dependentSchemas", "items", "prefixItems",
        "minItems", "maxItems", "uniqueItems", "contains", "minContains", "maxContains", "minLength", "maxLength", "pattern",
        "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "allOf", "anyOf", "oneOf", "not", "if",
        "then", "else", "format",
    };

    private static readonly HashSet<string> TypeNames = new(StringComparer.Ordinal)
    {
        "null", "boolean", "object", "array", "number", "integer", "string",
    };

    private readonly Dictionary<string, JsonElement> _documents = new(StringComparer.Ordinal);
    private readonly Dictionary<string, Regex> _patterns = new(StringComparer.Ordinal);
    private readonly Lock _gate = new();

    /// <summary>
    /// Adds a schema document. Its identity is its root <c>$id</c>, or <paramref name="retrievalUri"/>
    /// when it has none. The whole document is checked now; a schema it references may be added later.
    /// </summary>
    public Uri Add(JsonElement schema, Uri? retrievalUri = null)
    {
        Uri id;
        if (schema.ValueKind == JsonValueKind.Object && schema.TryGetProperty("$id", out var idElement))
        {
            if (idElement.ValueKind != JsonValueKind.String
                || !Uri.TryCreate(idElement.GetString(), UriKind.Absolute, out id!)
                || id.Fragment.Length > 1)
            {
                throw new JsonSchemaException("$id must be an absolute URI without a fragment.");
            }
        }
        else if (retrievalUri is not null && retrievalUri.IsAbsoluteUri)
        {
            id = retrievalUri;
        }
        else
        {
            throw new JsonSchemaException("A schema without $id needs an absolute retrieval URI.");
        }

        var root = schema.Clone();
        lock (_gate)
        {
            CheckSchema(root, "#", isRoot: true);
            _documents[Key(id)] = root;
        }

        return id;
    }

    public bool Contains(Uri id) => _documents.ContainsKey(Key(id));

    /// <summary>Validates <paramref name="instance"/> against the schema identified by <paramref name="schemaId"/> (a fragment may point inside it).</summary>
    public SchemaValidationResult Validate(JsonElement instance, Uri schemaId)
    {
        ArgumentNullException.ThrowIfNull(schemaId);
        var (documentId, schema) = Resolve(schemaId);
        var errors = new List<SchemaError>();
        new Evaluator(this, errors).Evaluate(instance, schema, documentId, string.Empty, 0);
        return errors.Count == 0 ? SchemaValidationResult.Valid : new SchemaValidationResult(errors);
    }

    private static string Key(Uri id)
    {
        var text = id.GetComponents(UriComponents.AbsoluteUri & ~UriComponents.Fragment, UriFormat.UriEscaped);
        return text;
    }

    private (Uri DocumentId, JsonElement Schema) Resolve(Uri reference)
    {
        if (!_documents.TryGetValue(Key(reference), out var document))
        {
            throw new JsonSchemaException($"Schema '{reference}' is not registered.");
        }

        var documentId = new Uri(Key(reference), UriKind.Absolute);
        var fragment = Uri.UnescapeDataString(reference.Fragment.TrimStart('#'));
        if (fragment.Length == 0)
        {
            return (documentId, document);
        }

        if (fragment[0] != '/')
        {
            throw new JsonSchemaException($"Reference '{reference}' uses a plain-name fragment, which is not supported.");
        }

        var current = document;
        foreach (var rawToken in fragment[1..].Split('/'))
        {
            var token = rawToken.Replace("~1", "/", StringComparison.Ordinal).Replace("~0", "~", StringComparison.Ordinal);
            if (current.ValueKind == JsonValueKind.Object && current.TryGetProperty(token, out var next))
            {
                current = next;
            }
            else if (current.ValueKind == JsonValueKind.Array
                && int.TryParse(token, NumberStyles.None, CultureInfo.InvariantCulture, out var index)
                && index < current.GetArrayLength())
            {
                current = current[index];
            }
            else
            {
                throw new JsonSchemaException($"Reference '{reference}' does not resolve.");
            }
        }

        return (documentId, current);
    }

    private Regex GetPattern(string pattern)
    {
        lock (_gate)
        {
            if (_patterns.TryGetValue(pattern, out var regex))
            {
                return regex;
            }

            try
            {
                regex = new Regex(TranslatePattern(pattern), RegexOptions.CultureInvariant, PatternTimeout);
            }
            catch (ArgumentException exception)
            {
                throw new JsonSchemaException($"Pattern '{pattern}' does not compile.", exception);
            }

            _patterns[pattern] = regex;
            return regex;
        }
    }

    /// <summary>Translates an ECMA-262 pattern so .NET gives it ECMA meaning: ASCII <c>\d</c> and <c>\w</c>, <c>$</c> only at the end, <c>.</c> excluding line terminators.</summary>
    internal static string TranslatePattern(string pattern)
    {
        var builder = new StringBuilder(pattern.Length + 16);
        var inClass = false;
        for (var i = 0; i < pattern.Length; i++)
        {
            var c = pattern[i];
            if (c == '\\')
            {
                if (i + 1 >= pattern.Length)
                {
                    throw new JsonSchemaException($"Pattern '{pattern}' ends with a lone backslash.");
                }

                var next = pattern[++i];
                switch (next)
                {
                    case 'd':
                        builder.Append(inClass ? "0-9" : "[0-9]");
                        break;
                    case 'w':
                        builder.Append(inClass ? "a-zA-Z0-9_" : "[a-zA-Z0-9_]");
                        break;
                    case 'D' when !inClass:
                        builder.Append("[^0-9]");
                        break;
                    case 'W' when !inClass:
                        builder.Append("[^a-zA-Z0-9_]");
                        break;
                    case 'D':
                    case 'W':
                        throw new JsonSchemaException($"Pattern '{pattern}' negates a class inside a class, which is not supported.");
                    default:
                        builder.Append('\\').Append(next);
                        break;
                }

                continue;
            }

            if (inClass)
            {
                if (c == ']')
                {
                    inClass = false;
                }

                builder.Append(c);
                continue;
            }

            switch (c)
            {
                case '[':
                    inClass = true;
                    builder.Append(c);
                    if (i + 1 < pattern.Length && pattern[i + 1] == '^')
                    {
                        builder.Append('^');
                        i++;
                    }

                    // ECMA reads a leading ']' as an empty class; .NET reads it as a literal. Refuse the ambiguity.
                    if (i + 1 < pattern.Length && pattern[i + 1] == ']')
                    {
                        throw new JsonSchemaException($"Pattern '{pattern}' has an empty character class.");
                    }

                    break;
                case '$':
                    builder.Append(@"\z");
                    break;
                case '.':
                    builder.Append(@"[^\n\r  ]");
                    break;
                default:
                    builder.Append(c);
                    break;
            }
        }

        if (inClass)
        {
            throw new JsonSchemaException($"Pattern '{pattern}' has an unterminated character class.");
        }

        return builder.ToString();
    }

    private void CheckSchema(JsonElement schema, string location, bool isRoot)
    {
        if (schema.ValueKind is JsonValueKind.True or JsonValueKind.False)
        {
            return;
        }

        if (schema.ValueKind != JsonValueKind.Object)
        {
            throw new JsonSchemaException($"{location}: a schema must be an object or a boolean.");
        }

        foreach (var keyword in schema.EnumerateObject())
        {
            var name = keyword.Name;
            var value = keyword.Value;
            var at = $"{location}/{name}";
            if (Annotations.Contains(name))
            {
                if (name == "$schema")
                {
                    if (!isRoot || value.ValueKind != JsonValueKind.String
                        || !string.Equals(value.GetString()?.TrimEnd('#'), Draft202012, StringComparison.Ordinal))
                    {
                        throw new JsonSchemaException($"{at}: only a root $schema of {Draft202012} is supported.");
                    }
                }
                else if (name == "$id" && !isRoot)
                {
                    throw new JsonSchemaException($"{at}: a nested $id is not supported.");
                }

                continue;
            }

            if (!Assertions.Contains(name))
            {
                throw new JsonSchemaException($"{at}: keyword '{name}' is not supported.");
            }

            switch (name)
            {
                case "$ref":
                    RequireKind(value, JsonValueKind.String, at);
                    break;
                case "$defs":
                case "properties":
                case "dependentSchemas":
                    RequireKind(value, JsonValueKind.Object, at);
                    foreach (var member in value.EnumerateObject())
                    {
                        CheckSchema(member.Value, $"{at}/{member.Name}", isRoot: false);
                    }

                    break;
                case "patternProperties":
                    RequireKind(value, JsonValueKind.Object, at);
                    foreach (var member in value.EnumerateObject())
                    {
                        GetPattern(member.Name);
                        CheckSchema(member.Value, $"{at}/{member.Name}", isRoot: false);
                    }

                    break;
                case "additionalProperties":
                case "propertyNames":
                case "items":
                case "contains":
                case "not":
                case "if":
                case "then":
                case "else":
                    CheckSchema(value, at, isRoot: false);
                    break;
                case "prefixItems":
                case "allOf":
                case "anyOf":
                case "oneOf":
                    RequireKind(value, JsonValueKind.Array, at);
                    if (value.GetArrayLength() == 0)
                    {
                        throw new JsonSchemaException($"{at}: must not be empty.");
                    }

                    var index = 0;
                    foreach (var item in value.EnumerateArray())
                    {
                        CheckSchema(item, $"{at}/{index++}", isRoot: false);
                    }

                    break;
                case "type":
                    if (value.ValueKind == JsonValueKind.String)
                    {
                        RequireTypeName(value, at);
                    }
                    else
                    {
                        RequireKind(value, JsonValueKind.Array, at);
                        foreach (var item in value.EnumerateArray())
                        {
                            RequireTypeName(item, at);
                        }
                    }

                    break;
                case "enum":
                    RequireKind(value, JsonValueKind.Array, at);
                    break;
                case "required":
                    RequireStringArray(value, at);
                    break;
                case "dependentRequired":
                    RequireKind(value, JsonValueKind.Object, at);
                    foreach (var member in value.EnumerateObject())
                    {
                        RequireStringArray(member.Value, $"{at}/{member.Name}");
                    }

                    break;
                case "minProperties":
                case "maxProperties":
                case "minItems":
                case "maxItems":
                case "minContains":
                case "maxContains":
                case "minLength":
                case "maxLength":
                    if (value.ValueKind != JsonValueKind.Number || !IsInteger(value) || value.GetDouble() < 0)
                    {
                        throw new JsonSchemaException($"{at}: must be a non-negative integer.");
                    }

                    break;
                case "uniqueItems":
                    if (value.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                    {
                        throw new JsonSchemaException($"{at}: must be a boolean.");
                    }

                    break;
                case "pattern":
                    RequireKind(value, JsonValueKind.String, at);
                    GetPattern(value.GetString()!);
                    break;
                case "minimum":
                case "maximum":
                case "exclusiveMinimum":
                case "exclusiveMaximum":
                    RequireKind(value, JsonValueKind.Number, at);
                    break;
                case "multipleOf":
                    if (value.ValueKind != JsonValueKind.Number || value.GetDouble() <= 0)
                    {
                        throw new JsonSchemaException($"{at}: must be a number greater than zero.");
                    }

                    break;
                case "format":
                    RequireKind(value, JsonValueKind.String, at);
                    if (!string.Equals(value.GetString(), "date-time", StringComparison.Ordinal))
                    {
                        throw new JsonSchemaException($"{at}: format '{value.GetString()}' is not supported.");
                    }

                    break;
                default:
                    break;
            }
        }
    }

    private static void RequireKind(JsonElement value, JsonValueKind kind, string at)
    {
        if (value.ValueKind != kind)
        {
            throw new JsonSchemaException($"{at}: must be a JSON {kind.ToString().ToLowerInvariant()}.");
        }
    }

    private static void RequireTypeName(JsonElement value, string at)
    {
        if (value.ValueKind != JsonValueKind.String || !TypeNames.Contains(value.GetString()!))
        {
            throw new JsonSchemaException($"{at}: unknown type.");
        }
    }

    private static void RequireStringArray(JsonElement value, string at)
    {
        RequireKind(value, JsonValueKind.Array, at);
        foreach (var item in value.EnumerateArray())
        {
            RequireKind(item, JsonValueKind.String, at);
        }
    }

    internal static bool IsInteger(JsonElement number)
    {
        if (number.TryGetDecimal(out var d))
        {
            return decimal.Truncate(d) == d;
        }

        var x = number.GetDouble();
        return double.IsFinite(x) && Math.Floor(x) == x;
    }

    private sealed class Evaluator(JsonSchemaSet set, List<SchemaError> errors)
    {
        public void Evaluate(JsonElement instance, JsonElement schema, Uri baseUri, string path, int depth)
        {
            if (depth > MaxDepth)
            {
                errors.Add(new SchemaError(path, "schema recursion is too deep"));
                return;
            }

            if (schema.ValueKind == JsonValueKind.True)
            {
                return;
            }

            if (schema.ValueKind == JsonValueKind.False)
            {
                errors.Add(new SchemaError(path, "no value is allowed here"));
                return;
            }

            foreach (var keyword in schema.EnumerateObject())
            {
                Apply(keyword.Name, keyword.Value, instance, schema, baseUri, path, depth);
            }
        }

        private bool Passes(JsonElement instance, JsonElement schema, Uri baseUri, string path, int depth)
        {
            var scratch = new List<SchemaError>();
            new Evaluator(set, scratch).Evaluate(instance, schema, baseUri, path, depth);
            return scratch.Count == 0;
        }

        private void Apply(string name, JsonElement value, JsonElement instance, JsonElement schema, Uri baseUri, string path, int depth)
        {
            switch (name)
            {
                case "$ref":
                    var target = new Uri(baseUri, value.GetString()!);
                    var (documentId, resolved) = set.Resolve(target);
                    Evaluate(instance, resolved, documentId, path, depth + 1);
                    break;
                case "type":
                    if (!MatchesType(instance, value))
                    {
                        errors.Add(new SchemaError(path, $"must be of type {value.GetRawText()}"));
                    }

                    break;
                case "enum":
                    if (!value.EnumerateArray().Any(option => JsonEquals(option, instance)))
                    {
                        errors.Add(new SchemaError(path, "must be one of the enumerated values"));
                    }

                    break;
                case "const":
                    if (!JsonEquals(value, instance))
                    {
                        errors.Add(new SchemaError(path, $"must equal {value.GetRawText()}"));
                    }

                    break;
                case "allOf":
                    foreach (var sub in value.EnumerateArray())
                    {
                        Evaluate(instance, sub, baseUri, path, depth + 1);
                    }

                    break;
                case "anyOf":
                    if (!value.EnumerateArray().Any(sub => Passes(instance, sub, baseUri, path, depth + 1)))
                    {
                        errors.Add(new SchemaError(path, "must match at least one schema in anyOf"));
                    }

                    break;
                case "oneOf":
                    var count = value.EnumerateArray().Count(sub => Passes(instance, sub, baseUri, path, depth + 1));
                    if (count != 1)
                    {
                        errors.Add(new SchemaError(path, $"must match exactly one schema in oneOf (matched {count})"));
                    }

                    break;
                case "not":
                    if (Passes(instance, value, baseUri, path, depth + 1))
                    {
                        errors.Add(new SchemaError(path, "must not match the schema in not"));
                    }

                    break;
                case "if":
                    var branch = Passes(instance, value, baseUri, path, depth + 1) ? "then" : "else";
                    if (schema.TryGetProperty(branch, out var branchSchema))
                    {
                        Evaluate(instance, branchSchema, baseUri, path, depth + 1);
                    }

                    break;
                default:
                    switch (instance.ValueKind)
                    {
                        case JsonValueKind.Object:
                            ApplyObject(name, value, instance, schema, baseUri, path, depth);
                            break;
                        case JsonValueKind.Array:
                            ApplyArray(name, value, instance, schema, baseUri, path, depth);
                            break;
                        case JsonValueKind.String:
                            ApplyString(name, value, instance.GetString()!, path);
                            break;
                        case JsonValueKind.Number:
                            ApplyNumber(name, value, instance, path);
                            break;
                        default:
                            break;
                    }

                    break;
            }
        }

        private void ApplyObject(string name, JsonElement value, JsonElement instance, JsonElement schema, Uri baseUri, string path, int depth)
        {
            switch (name)
            {
                case "properties":
                    foreach (var member in instance.EnumerateObject())
                    {
                        if (value.TryGetProperty(member.Name, out var sub))
                        {
                            Evaluate(member.Value, sub, baseUri, Child(path, member.Name), depth + 1);
                        }
                    }

                    break;
                case "patternProperties":
                    foreach (var member in instance.EnumerateObject())
                    {
                        foreach (var pattern in value.EnumerateObject())
                        {
                            if (IsMatch(pattern.Name, member.Name, path))
                            {
                                Evaluate(member.Value, pattern.Value, baseUri, Child(path, member.Name), depth + 1);
                            }
                        }
                    }

                    break;
                case "additionalProperties":
                    var hasProperties = schema.TryGetProperty("properties", out var properties);
                    var hasPatterns = schema.TryGetProperty("patternProperties", out var patterns);
                    foreach (var member in instance.EnumerateObject())
                    {
                        if (hasProperties && properties.TryGetProperty(member.Name, out _))
                        {
                            continue;
                        }

                        if (hasPatterns && patterns.EnumerateObject().Any(p => IsMatch(p.Name, member.Name, path)))
                        {
                            continue;
                        }

                        if (value.ValueKind == JsonValueKind.False)
                        {
                            errors.Add(new SchemaError(Child(path, member.Name), "is not an allowed property"));
                        }
                        else
                        {
                            Evaluate(member.Value, value, baseUri, Child(path, member.Name), depth + 1);
                        }
                    }

                    break;
                case "propertyNames":
                    foreach (var member in instance.EnumerateObject())
                    {
                        using var nameDocument = JsonDocument.Parse(JsonSerializer.Serialize(member.Name));
                        if (!Passes(nameDocument.RootElement, value, baseUri, Child(path, member.Name), depth + 1))
                        {
                            errors.Add(new SchemaError(Child(path, member.Name), "property name is not allowed"));
                        }
                    }

                    break;
                case "required":
                    foreach (var required in value.EnumerateArray())
                    {
                        if (!instance.TryGetProperty(required.GetString()!, out _))
                        {
                            errors.Add(new SchemaError(path, $"must have required property '{required.GetString()}'"));
                        }
                    }

                    break;
                case "minProperties":
                    if (instance.EnumerateObject().Count() < value.GetInt32())
                    {
                        errors.Add(new SchemaError(path, $"must have at least {value.GetInt32()} properties"));
                    }

                    break;
                case "maxProperties":
                    if (instance.EnumerateObject().Count() > value.GetInt32())
                    {
                        errors.Add(new SchemaError(path, $"must have at most {value.GetInt32()} properties"));
                    }

                    break;
                case "dependentRequired":
                    foreach (var dependency in value.EnumerateObject())
                    {
                        if (!instance.TryGetProperty(dependency.Name, out _))
                        {
                            continue;
                        }

                        foreach (var required in dependency.Value.EnumerateArray())
                        {
                            if (!instance.TryGetProperty(required.GetString()!, out _))
                            {
                                errors.Add(new SchemaError(path, $"must have property '{required.GetString()}' when '{dependency.Name}' is present"));
                            }
                        }
                    }

                    break;
                case "dependentSchemas":
                    foreach (var dependency in value.EnumerateObject())
                    {
                        if (instance.TryGetProperty(dependency.Name, out _))
                        {
                            Evaluate(instance, dependency.Value, baseUri, path, depth + 1);
                        }
                    }

                    break;
                default:
                    break;
            }
        }

        private void ApplyArray(string name, JsonElement value, JsonElement instance, JsonElement schema, Uri baseUri, string path, int depth)
        {
            var length = instance.GetArrayLength();
            switch (name)
            {
                case "prefixItems":
                    var prefix = 0;
                    foreach (var sub in value.EnumerateArray())
                    {
                        if (prefix >= length)
                        {
                            break;
                        }

                        Evaluate(instance[prefix], sub, baseUri, Child(path, prefix), depth + 1);
                        prefix++;
                    }

                    break;
                case "items":
                    var start = schema.TryGetProperty("prefixItems", out var prefixItems) ? prefixItems.GetArrayLength() : 0;
                    for (var i = start; i < length; i++)
                    {
                        Evaluate(instance[i], value, baseUri, Child(path, i), depth + 1);
                    }

                    break;
                case "minItems":
                    if (length < value.GetInt32())
                    {
                        errors.Add(new SchemaError(path, $"must have at least {value.GetInt32()} items"));
                    }

                    break;
                case "maxItems":
                    if (length > value.GetInt32())
                    {
                        errors.Add(new SchemaError(path, $"must have at most {value.GetInt32()} items"));
                    }

                    break;
                case "uniqueItems":
                    if (value.ValueKind == JsonValueKind.True)
                    {
                        for (var i = 0; i < length; i++)
                        {
                            for (var j = i + 1; j < length; j++)
                            {
                                if (JsonEquals(instance[i], instance[j]))
                                {
                                    errors.Add(new SchemaError(path, $"items {i} and {j} are equal; items must be unique"));
                                    return;
                                }
                            }
                        }
                    }

                    break;
                case "contains":
                    var matches = 0;
                    for (var i = 0; i < length; i++)
                    {
                        if (Passes(instance[i], value, baseUri, Child(path, i), depth + 1))
                        {
                            matches++;
                        }
                    }

                    var min = schema.TryGetProperty("minContains", out var minContains) ? minContains.GetInt32() : 1;
                    var max = schema.TryGetProperty("maxContains", out var maxContains) ? maxContains.GetInt32() : int.MaxValue;
                    if (matches < min || matches > max)
                    {
                        errors.Add(new SchemaError(path, $"must contain between {min} and {(max == int.MaxValue ? "any number of" : max)} matching items (found {matches})"));
                    }

                    break;
                default:
                    break;
            }
        }

        private void ApplyString(string name, JsonElement value, string text, string path)
        {
            switch (name)
            {
                case "minLength":
                    if (CodePoints(text) < value.GetInt32())
                    {
                        errors.Add(new SchemaError(path, $"must be at least {value.GetInt32()} characters long"));
                    }

                    break;
                case "maxLength":
                    if (CodePoints(text) > value.GetInt32())
                    {
                        errors.Add(new SchemaError(path, $"must be at most {value.GetInt32()} characters long"));
                    }

                    break;
                case "pattern":
                    if (!IsMatch(value.GetString()!, text, path))
                    {
                        errors.Add(new SchemaError(path, $"must match pattern {value.GetString()}"));
                    }

                    break;
                case "format":
                    if (!DateTimeFormat.IsValid(text))
                    {
                        errors.Add(new SchemaError(path, "must be an RFC 3339 date-time"));
                    }

                    break;
                default:
                    break;
            }
        }

        private void ApplyNumber(string name, JsonElement value, JsonElement instance, string path)
        {
            switch (name)
            {
                case "minimum":
                    if (CompareNumbers(instance, value) < 0)
                    {
                        errors.Add(new SchemaError(path, $"must be >= {value.GetRawText()}"));
                    }

                    break;
                case "maximum":
                    if (CompareNumbers(instance, value) > 0)
                    {
                        errors.Add(new SchemaError(path, $"must be <= {value.GetRawText()}"));
                    }

                    break;
                case "exclusiveMinimum":
                    if (CompareNumbers(instance, value) <= 0)
                    {
                        errors.Add(new SchemaError(path, $"must be > {value.GetRawText()}"));
                    }

                    break;
                case "exclusiveMaximum":
                    if (CompareNumbers(instance, value) >= 0)
                    {
                        errors.Add(new SchemaError(path, $"must be < {value.GetRawText()}"));
                    }

                    break;
                case "multipleOf":
                    bool multiple;
                    if (instance.TryGetDecimal(out var x) && value.TryGetDecimal(out var m))
                    {
                        multiple = x % m == 0;
                    }
                    else
                    {
                        var quotient = instance.GetDouble() / value.GetDouble();
                        multiple = double.IsFinite(quotient) && Math.Floor(quotient) == quotient;
                    }

                    if (!multiple)
                    {
                        errors.Add(new SchemaError(path, $"must be a multiple of {value.GetRawText()}"));
                    }

                    break;
                default:
                    break;
            }
        }

        private bool IsMatch(string pattern, string text, string path)
        {
            try
            {
                return set.GetPattern(pattern).IsMatch(text);
            }
            catch (RegexMatchTimeoutException)
            {
                errors.Add(new SchemaError(path, $"pattern {pattern} timed out"));
                return false;
            }
        }
    }

    private static string Child(string path, string name) =>
        $"{path}/{name.Replace("~", "~0", StringComparison.Ordinal).Replace("/", "~1", StringComparison.Ordinal)}";

    private static string Child(string path, int index) => $"{path}/{index.ToString(CultureInfo.InvariantCulture)}";

    private static int CodePoints(string text)
    {
        var count = 0;
        for (var i = 0; i < text.Length; i++)
        {
            if (char.IsHighSurrogate(text[i]) && i + 1 < text.Length && char.IsLowSurrogate(text[i + 1]))
            {
                i++;
            }

            count++;
        }

        return count;
    }

    private static bool MatchesType(JsonElement instance, JsonElement type)
    {
        if (type.ValueKind == JsonValueKind.Array)
        {
            return type.EnumerateArray().Any(t => MatchesType(instance, t));
        }

        return type.GetString() switch
        {
            "null" => instance.ValueKind == JsonValueKind.Null,
            "boolean" => instance.ValueKind is JsonValueKind.True or JsonValueKind.False,
            "object" => instance.ValueKind == JsonValueKind.Object,
            "array" => instance.ValueKind == JsonValueKind.Array,
            "string" => instance.ValueKind == JsonValueKind.String,
            "number" => instance.ValueKind == JsonValueKind.Number,
            "integer" => instance.ValueKind == JsonValueKind.Number && IsInteger(instance),
            _ => false,
        };
    }

    private static int CompareNumbers(JsonElement a, JsonElement b)
    {
        if (a.TryGetDecimal(out var x) && b.TryGetDecimal(out var y))
        {
            return x.CompareTo(y);
        }

        return a.GetDouble().CompareTo(b.GetDouble());
    }

    /// <summary>JSON value equality: numbers by value, objects regardless of member order.</summary>
    public static bool JsonEquals(JsonElement a, JsonElement b)
    {
        if (a.ValueKind != b.ValueKind)
        {
            return false;
        }

        switch (a.ValueKind)
        {
            case JsonValueKind.Number:
                return CompareNumbers(a, b) == 0;
            case JsonValueKind.String:
                return string.Equals(a.GetString(), b.GetString(), StringComparison.Ordinal);
            case JsonValueKind.Array:
                if (a.GetArrayLength() != b.GetArrayLength())
                {
                    return false;
                }

                for (var i = 0; i < a.GetArrayLength(); i++)
                {
                    if (!JsonEquals(a[i], b[i]))
                    {
                        return false;
                    }
                }

                return true;
            case JsonValueKind.Object:
                var count = 0;
                foreach (var member in a.EnumerateObject())
                {
                    count++;
                    if (!b.TryGetProperty(member.Name, out var other) || !JsonEquals(member.Value, other))
                    {
                        return false;
                    }
                }

                return count == b.EnumerateObject().Count();
            default:
                return true;
        }
    }
}
