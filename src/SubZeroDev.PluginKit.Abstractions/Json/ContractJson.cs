using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace SubZeroDev.PluginKit.Json;

/// <summary>Serializer settings for the contract's JSON documents: camelCase names, unknown members kept out of the typed view.</summary>
public static class ContractJson
{
    public static JsonSerializerOptions Options { get; } = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        AllowDuplicateProperties = false,
        WriteIndented = false,
        Converters = { new UtcTimestampConverter() },
    };

    /// <summary>Formats an instant the way the contract's timestamps require: UTC with a <c>Z</c> suffix.</summary>
    public static string FormatTimestamp(DateTimeOffset value) =>
        value.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fffffff'Z'", System.Globalization.CultureInfo.InvariantCulture);

    private sealed class UtcTimestampConverter : JsonConverter<DateTimeOffset>
    {
        public override DateTimeOffset Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
        {
            if (reader.TryGetDateTimeOffset(out var value))
            {
                return value;
            }

            // .NET has no leap second, so 23:59:60 UTC reads as the last tick of 23:59:59. Anything else that does
            // not parse throws as before.
            return LeapSecond(reader.GetString()!) ?? reader.GetDateTimeOffset();
        }

        private static DateTimeOffset? LeapSecond(string text)
        {
            // Only with an offset: without one the hour would be local time, and 23:59 UTC could not be checked.
            var offset = text.EndsWith('Z') || text.EndsWith('z') || (text.Length >= 25 && text[^6] is '+' or '-');
            if (!offset || text.Length < 20 || text[16] != ':' || text[17] != '6' || text[18] != '0')
            {
                return null;
            }

            var json = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(string.Concat(text.AsSpan(0, 17), "59", text.AsSpan(19))));
            var reader = new Utf8JsonReader(json);
            if (!reader.Read() || !reader.TryGetDateTimeOffset(out var value) || value.UtcDateTime is not { Hour: 23, Minute: 59 })
            {
                return null;
            }

            return new DateTimeOffset(value.Ticks - (value.Ticks % TimeSpan.TicksPerSecond) + TimeSpan.TicksPerSecond - 1, value.Offset);
        }

        public override void Write(Utf8JsonWriter writer, DateTimeOffset value, JsonSerializerOptions options) =>
            writer.WriteStringValue(FormatTimestamp(value));
    }

    public static T Deserialize<T>(JsonElement element) =>
        element.Deserialize<T>(Options) ?? throw new JsonException($"Expected a {typeof(T).Name}, found null.");
}
