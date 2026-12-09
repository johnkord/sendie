# Build stage
FROM mcr.microsoft.com/dotnet/sdk:11.0.101@sha256:6a14ece77c00a311b43289dd63ba7ae5aec70242374648fb9c32e629a1434f7d AS build
WORKDIR /src

# Copy csproj and restore
COPY Sendie.Server.csproj .
RUN dotnet restore

# Copy everything else and build
COPY . .
RUN dotnet publish --no-restore -c Release -o /app/publish

# Runtime stage
FROM mcr.microsoft.com/dotnet/aspnet:10.0.15@sha256:446dbac5f41166b69462c29c109999b5bfc893993c4fe112cfe4a25e953272c5 AS runtime
WORKDIR /app

# Use the non-root app identity built into Microsoft .NET images. Pre-create
# the data dirs that Data Protection / AllowListService write into.
RUN mkdir -p /app/data/keys \
 && chown -R app:app /app \
 && chmod 700 /app/data/keys
USER $APP_UID

# Copy published output owned by the runtime user
COPY --from=build --chown=app:app /app/publish .
COPY LICENSE.txt .
COPY licenses/AspNet.Security.OAuth.Discord.txt ./licenses/

# Expose port
EXPOSE 8080

# Set environment variables
ENV ASPNETCORE_URLS=http://127.0.0.1:8080
ENV ASPNETCORE_ENVIRONMENT=Production

ENTRYPOINT ["dotnet", "Sendie.Server.dll"]
