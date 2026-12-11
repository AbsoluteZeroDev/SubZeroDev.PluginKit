using System.Text.Json;
using SubZeroDev.PluginKit.Json;

namespace SubZeroDev.PluginKit.Schema;

public enum ContractSchema
{
    PluginManifest,
    ResultEnvelope,
    AppProfileManifest,
    ExtensionDescriptor,
    PackageDescriptor,
}

/// <summary>
/// The PluginContract schemas, embedded from the pinned contract submodule. Each schema keeps its own version,
/// so a schema's <c>$id</c> is read from the embedded document rather than assumed.
/// </summary>
public static class ContractSchemas
{
    private static readonly Lazy<IReadOnlyDictionary<ContractSchema, Uri>> Ids = new(LoadIds);
    private static readonly Lazy<JsonSchemaSet> Shared = new(Load);

    public static JsonSchemaSet Set => Shared.Value;

    /// <summary>The schema's <c>$id</c>, e.g. https://schemas.subzerodev.com/package-descriptor/1.1.0/package-descriptor.schema.json.</summary>
    public static Uri IdOf(ContractSchema schema) =>
        Ids.Value.TryGetValue(schema, out var id) ? id : throw new ArgumentOutOfRangeException(nameof(schema));

    public static SchemaValidationResult Validate(ContractSchema schema, JsonElement instance) =>
        Set.Validate(instance, IdOf(schema));

    /// <summary>
    /// A schema set preloaded with the contract schemas, for validating a plugin's own command schemas
    /// alongside them. Each call returns a new set.
    /// </summary>
    public static JsonSchemaSet CreateSet()
    {
        var set = new JsonSchemaSet();
        foreach (var schema in Enum.GetValues<ContractSchema>())
        {
            using var document = Open(schema);
            set.Add(document.RootElement);
        }

        return set;
    }

    private static string NameOf(ContractSchema schema) => schema switch
    {
        ContractSchema.PluginManifest => "plugin-manifest",
        ContractSchema.ResultEnvelope => "result-envelope",
        ContractSchema.AppProfileManifest => "app-profile-manifest",
        ContractSchema.ExtensionDescriptor => "extension-descriptor",
        ContractSchema.PackageDescriptor => "package-descriptor",
        _ => throw new ArgumentOutOfRangeException(nameof(schema)),
    };

    private static JsonDocument Open(ContractSchema schema)
    {
        var resource = $"SubZeroDev.PluginKit.Schemas.{NameOf(schema)}.schema.json";
        using var stream = typeof(ContractSchemas).Assembly.GetManifestResourceStream(resource)
            ?? throw new InvalidOperationException($"Embedded schema '{resource}' is missing.");
        return StrictJson.Parse(stream);
    }

    private static Dictionary<ContractSchema, Uri> LoadIds()
    {
        var ids = new Dictionary<ContractSchema, Uri>();
        foreach (var schema in Enum.GetValues<ContractSchema>())
        {
            using var document = Open(schema);
            var id = document.RootElement.TryGetProperty("$id", out var value) && value.ValueKind == JsonValueKind.String
                ? value.GetString()!
                : throw new InvalidOperationException($"Embedded schema '{NameOf(schema)}' has no $id.");
            ids[schema] = new Uri(id, UriKind.Absolute);
        }

        return ids;
    }

    private static JsonSchemaSet Load() => CreateSet();
}
