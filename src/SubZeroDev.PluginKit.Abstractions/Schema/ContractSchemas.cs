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

/// <summary>The PluginContract 1.0.0 schemas, embedded from the pinned contract submodule.</summary>
public static class ContractSchemas
{
    private static readonly Lazy<JsonSchemaSet> Shared = new(Load);

    public static JsonSchemaSet Set => Shared.Value;

    public static Uri IdOf(ContractSchema schema)
    {
        var name = schema switch
        {
            ContractSchema.PluginManifest => "plugin-manifest",
            ContractSchema.ResultEnvelope => "result-envelope",
            ContractSchema.AppProfileManifest => "app-profile-manifest",
            ContractSchema.ExtensionDescriptor => "extension-descriptor",
            ContractSchema.PackageDescriptor => "package-descriptor",
            _ => throw new ArgumentOutOfRangeException(nameof(schema)),
        };
        return new Uri($"https://schemas.subzerodev.com/{name}/1.0.0/{name}.schema.json");
    }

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
            var resource = $"SubZeroDev.PluginKit.Schemas.{IdOf(schema).Segments[^1]}";
            using var stream = typeof(ContractSchemas).Assembly.GetManifestResourceStream(resource)
                ?? throw new InvalidOperationException($"Embedded schema '{resource}' is missing.");
            using var document = StrictJson.Parse(stream);
            set.Add(document.RootElement);
        }

        return set;
    }

    private static JsonSchemaSet Load() => CreateSet();
}
